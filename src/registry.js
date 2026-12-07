// Shared read-only npm registry logic for the two internal package repos.
//
// The front proxy (src/proxy.js) serves these routes under the single prefix
// `/registry`, so build machines only configure ONE registry address that
// aggregates BOTH repositories:
//
//   GET  /registry/-/ping                         liveness
//   GET  /registry/index                         aggregated index (the "索引回包")
//   POST /registry/admin/reindex                 force manifest reload (demo)
//   GET  /registry/<unscoped-name>                npm packument
//   GET  /registry/<name>/<version>              npm version document
//   GET  /registry/tarball/<repo>/<sha256>/<f>   digest+repo PINNED tarball
//
// Index rules (see task):
//  * Each repo's manifest.json is read; only entries whose `file` ends in
//    `.tgz` are indexed (readme.txt / manifest.json / checksums are ignored).
//  * Same name+version with identical SHA-256 across repos merges into ONE
//    installable entry (the link is bound to the canonical repo + digest and
//    every source is recorded).
//  * Same name+version with DIFFERENT SHA-256 is a conflict: that version is
//    removed from the installable list, while the index reports every
//    conflicting repo/file/digest. Other versions stay installable.
//  * If either manifest cannot be read or parsed/validated, every registry
//    metadata response fails with 503 source_unavailable ("源站不可用").
//  * A tarball link carries repo id AND the expected sha256. Delivery fetches
//    the live file from that repo through the origin-pull path, enforces the
//    8 MiB per-package cap, and only returns bytes whose sha256 equals the
//    pin. After a source-side replacement the old link therefore cannot
//    deliver the new bytes: it gets an explicit 409/404 error instead.
//
// Zero runtime dependencies (Node built-ins only).
import crypto from 'node:crypto';
import { REPO_LIST, config } from './config.js';

export const REGISTRY_PREFIX = '/registry';
export const DEFAULT_MAX_PACKAGE_BYTES = 8 * 1024 * 1024; // 8 MiB
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;

const SHA256_RE = /^[a-f0-9]{64}$/;
// Conservative unscoped npm package name: lowercase start, URL-safe chars.
const UNSCOPED_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,213}$/;
// Flat .tgz file name inside a repo data directory (no separators/traversal).
const TGZ_FILE_RE = /^[A-Za-z0-9._-]+\.tgz$/;

export class SourceUnavailableError extends Error {
  constructor(reason, details = {}) {
    super(`source unavailable: ${reason}`);
    this.name = 'SourceUnavailableError';
    this.status = 503;
    this.code = 'source_unavailable';
    this.reason = reason;
    this.details = details;
  }
}

export function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function isUnscopedName(name) {
  return typeof name === 'string' && UNSCOPED_NAME_RE.test(name) && !name.includes('..');
}

export function isTgzFileName(file) {
  return typeof file === 'string' && TGZ_FILE_RE.test(file);
}

/**
 * Parse + minimally validate one repo manifest document.
 * Throws SourceUnavailableError (-> HTTP 503) when the manifest cannot be
 * read by the caller (fetch status / transport) or cannot be parsed as JSON
 * / does not carry the expected `packages` array.
 */
export function parseManifestDocument(text, repo) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    throw new SourceUnavailableError('manifest_parse_failed', {
      repo: repo?.id,
      label: repo?.label,
      domain: repo?.domain,
      file: 'manifest.json',
      parseError: err?.message || String(err),
    });
  }
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.packages)) {
    throw new SourceUnavailableError('manifest_invalid_shape', {
      repo: repo?.id,
      label: repo?.label,
      domain: repo?.domain,
      file: 'manifest.json',
      reason: 'manifest JSON must be an object with a "packages" array',
    });
  }
  return doc;
}

/** Numeric-ish semver comparison; newest first helper via compareVersions. */
export function compareVersions(a, b) {
  const parts = (v) => String(v).split(/[._-]/).map((seg) => (/^\d+$/.test(seg) ? Number(seg) : seg));
  const pa = parts(a);
  const pb = parts(b);
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i += 1) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (typeof x === 'number' && typeof y === 'number') {
      if (x !== y) return x < y ? -1 : 1;
    } else {
      const sx = String(x);
      const sy = String(y);
      if (sx !== sy) return sx < sy ? -1 : 1;
    }
  }
  return 0;
}

/**
 * Aggregate parsed manifests into the shared index model.
 *
 * @param {Array<{repo:object, doc:object}>} docs one entry per repo, in order
 * @param {object} [opts]
 * @param {number} [opts.maxPackageBytes]
 * @returns {object} serializable index (tarball paths are relative; render
 *                   absolute URLs with `renderIndexJson` / `buildPackument`).
 */
export function aggregateIndex(docs, opts = {}) {
  const maxPackageBytes = opts.maxPackageBytes || config.registryMaxPackageBytes || DEFAULT_MAX_PACKAGE_BYTES;
  const groups = new Map(); // name@version -> group
  const sources = [];
  const ignored = [];

  const ensureGroup = (name, version) => {
    const key = `${name}@${version}`;
    let g = groups.get(key);
    if (!g) {
      g = { key, name, version, occurrences: [] };
      groups.set(key, g);
    }
    return g;
  };

  for (const { repo, doc } of docs) {
    let tgzEntries = 0;
    doc.packages.forEach((ent, index) => {
      if (!ent || typeof ent !== 'object') return;
      const file = typeof ent.file === 'string' ? ent.file : '';
      // Rule: index only lists .tgz files referenced by the manifests.
      if (!file.toLowerCase().endsWith('.tgz')) return;
      // Count every .tgz referenced by the manifest (including names this
      // unscoped-only registry cannot serve); exclusions are recorded in `ignored`.
      tgzEntries += 1;

      const name = typeof ent.name === 'string' ? ent.name.trim() : '';
      const version = ent.version === undefined || ent.version === null ? '' : String(ent.version).trim();
      const sha = typeof ent.sha256 === 'string' ? ent.sha256.trim().toLowerCase() : '';

      if (!isUnscopedName(name)) {
        ignored.push({ repo: repo.id, index, name: name || null, version: version || null, file, reason: 'unsupported_or_scoped_name' });
        return;
      }
      if (!version) {
        throw new SourceUnavailableError('manifest_entry_invalid', { repo: repo.id, index, file, reason: 'missing version' });
      }
      if (!SHA256_RE.test(sha)) {
        throw new SourceUnavailableError('manifest_entry_invalid', {
          repo: repo.id, index, name, version, file, reason: 'sha256 must be 64 lowercase hex chars', sha256: ent.sha256 || null,
        });
      }
      if (!TGZ_FILE_RE.test(file)) {
        throw new SourceUnavailableError('manifest_entry_invalid', {
          repo: repo.id, index, name, version, file, reason: 'tgz file must be a flat safe file name',
        });
      }

      ensureGroup(name, version).occurrences.push({
        repoId: repo.id,
        label: repo.label || repo.id,
        domain: repo.domain || null,
        file,
        sha256: sha,
      });
    });

    sources.push({
      repo: repo.id,
      label: repo.label || repo.id,
      domain: repo.domain || null,
      manifest: 'manifest.json',
      manifestRepoField: typeof doc.repo === 'string' ? doc.repo : null,
      tgzEntries,
    });
  }

  const installable = [];
  const conflicts = [];

  for (const g of groups.values()) {
    const digests = [...new Set(g.occurrences.map((o) => o.sha256))].sort();
    if (digests.length === 1) {
      const canon = g.occurrences[0]; // repo order a then b => deterministic canonical source
      installable.push({
        name: g.name,
        version: g.version,
        nameVersion: g.key,
        sha256: digests[0],
        merged: g.occurrences.length > 1,
        occurrenceCount: g.occurrences.length,
        canonicalRepo: canon.repoId,
        file: canon.file,
        tarballPath: `${REGISTRY_PREFIX}/tarball/${canon.repoId}/${digests[0]}/${encodeURIComponent(canon.file)}`,
        repos: g.occurrences.map((o) => o.repoId),
        sources: g.occurrences.map((o) => ({
          repo: o.repoId, label: o.label, domain: o.domain, file: o.file, sha256: o.sha256,
        })),
      });
    } else {
      conflicts.push({
        name: g.name,
        version: g.version,
        nameVersion: g.key,
        reason: 'digest_mismatch',
        status: 'removed_from_installable_list',
        distinctSha256: digests,
        entries: g.occurrences.map((o) => ({
          repo: o.repoId, label: o.label, domain: o.domain, file: o.file, sha256: o.sha256,
        })),
      });
    }
  }

  installable.sort((a, b) => (a.name === b.name ? compareVersions(a.version, b.version) : a.name < b.name ? -1 : 1));
  conflicts.sort((a, b) => (a.name === b.name ? compareVersions(a.version, b.version) : a.name < b.name ? -1 : 1));

  return {
    service: 'shared-readonly-npm-registry',
    prefix: REGISTRY_PREFIX,
    generatedAt: new Date().toISOString(),
    maxPackageBytes,
    rule: {
      manifests: ['<repo>/manifest.json'],
      indexedFiles: '*.tgz only',
      merge: 'same name+version and identical sha256 -> one entry',
      conflict: 'same name+version with different sha256 -> version removed; conflicts listed',
      tarballBinding: 'tarball links encode repo id + pinned sha256',
    },
    sources,
    installable,
    conflicts,
    ignored,
    counts: {
      sources: sources.length,
      tgzEntries: sources.reduce((n, s) => n + s.tgzEntries, 0),
      installableVersions: installable.length,
      mergedEntries: installable.filter((e) => e.merged).length,
      conflictedVersions: conflicts.length,
    },
  };
}

/** Build name -> {versions: Map(version,entry), conflicts: Map(version,conflict)} view. */
export function indexByName(index) {
  const byName = new Map();
  const ensure = (name) => {
    let v = byName.get(name);
    if (!v) {
      v = { name, versions: new Map(), conflicts: new Map() };
      byName.set(name, v);
    }
    return v;
  };
  for (const e of index.installable) ensure(e.name).versions.set(e.version, e);
  for (const c of index.conflicts) ensure(c.name).conflicts.set(c.version, c);
  return byName;
}

/** Serialize the index with absolute tarball URLs for the requesting host. */
export function renderIndexJson(index, baseUrl) {
  return {
    ...index,
    installable: index.installable.map((e) => ({ ...e, tarball: `${baseUrl}${e.tarballPath}` })),
    conflicts: index.conflicts,
  };
}

function versionDoc(entry, baseUrl) {
  return {
    name: entry.name,
    version: entry.version,
    description: `${entry.name}@${entry.version} from the shared read-only internal npm registry`,
    private: true,
    dist: {
      tarball: `${baseUrl}${entry.tarballPath}`,
      // The registry enforces this same digest server-side on every delivery.
      'x-sha256': entry.sha256,
    },
    'x-registry': {
      shared: true,
      canonicalRepo: entry.canonicalRepo,
      sha256: entry.sha256,
      merged: entry.merged,
      occurrenceCount: entry.occurrenceCount,
      sources: entry.sources,
    },
  };
}

/** npm packument for one unscoped package (conflicted versions omitted). */
export function buildPackument(view, baseUrl, generatedAt = new Date().toISOString()) {
  const versions = {};
  const sorted = [...view.versions.entries()].sort((a, b) => compareVersions(a[0], b[0]));
  for (const [version, entry] of sorted) versions[version] = versionDoc(entry, baseUrl);

  const distTags = {};
  if (sorted.length > 0) distTags.latest = sorted[sorted.length - 1][0];

  const doc = {
    name: view.name,
    'dist-tags': distTags,
    versions,
    'x-registry': {
      service: 'shared-readonly-npm-registry',
      generatedAt,
      conflictedVersions: [...view.conflicts.values()].map((c) => ({
        version: c.version,
        reason: c.reason,
        entries: c.entries,
      })),
    },
  };
  // npm ignores unknown extension fields; surface conflicts at top level too
  // so `curl /registry/<name>` directly reveals them.
  if (view.conflicts.size > 0) {
    doc['x-conflicts'] = [...view.conflicts.values()].map((c) => ({
      name: c.name,
      version: c.version,
      reason: c.reason,
      status: c.status,
      entries: c.entries,
    }));
  }
  return doc;
}

/**
 * Parse `/registry/tarball/<repo>/<64hex>/<file>` from a pathname.
 * Returns {repoId, sha256, file} or null when the shape is not a pinned link.
 * `file` is decoded once; callers validate it with isTgzFileName.
 */
export function matchPinnedTarballPath(pathname) {
  const m = String(pathname || '').match(
    /^\/registry\/tarball\/([A-Za-z0-9_-]+)\/([a-fA-F0-9]{64})\/([^/]+)$/,
  );
  if (!m) return null;
  let file;
  try {
    file = decodeURIComponent(m[3]);
  } catch {
    file = m[3];
  }
  return { repoId: m[1], sha256: m[2].toLowerCase(), file };
}

export function requestBaseUrl(req) {
  const authority = req?.headers?.[':authority'] || req?.headers?.host || '127.0.0.1:8080';
  const proto = 'https'; // the front door is always TLS (HTTP/2 + HTTP/1.1)
  return `${proto}://${String(authority).split(',')[0].trim()}`;
}

function sendJson(res, status, obj, headers = {}) {
  const body = JSON.stringify(obj, null, 2);
  if (res.headersSent) {
    try { res.destroy(); } catch { /* noop */ }
    return true; // the request is considered handled (response already initiated)
  }
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    ...headers,
  });
  res.end(body);
  return true;
}

/**
 * Create the registry request router.
 *
 * @param {object} deps
 * @param {(repoKey:string, file:string, opts?:{maxBytes?:number}) => Promise<{
 *   status:number, headers:object, body:Buffer, tooLarge?:boolean,
 *   contentLength?:number}>} deps.fetchOriginBuffer
 *        Fetches a flat file from one repo THROUGH the origin-pull path.
 * @param {(line:object)=>void} [deps.log]
 * @param {number} [deps.maxPackageBytes]
 * @returns {(req:object,res:object,url:URL)=>Promise<boolean>}
 *          true when the request belonged to the registry (response sent).
 */
export function createRegistryRouter(deps) {
  const {
    fetchOriginBuffer,
    log = () => {},
    maxPackageBytes = config.registryMaxPackageBytes || DEFAULT_MAX_PACKAGE_BYTES,
  } = deps;

  // The index is rebuilt on EVERY metadata request by reading both
  // manifest.json files through the origin-pull path. We deliberately do not
  // serve a cached index: the task requires that an unreadable/unparsable
  // manifest is reported as source-unavailable immediately, and the demo's
  // replace/corrupt flows must be observable without a TTL window. The
  // manifests are tiny (two small JSON files).
  async function buildIndex() {
    const docs = [];
    // Fixed repo order a then b makes the canonical merged source deterministic.
    for (const repo of REPO_LIST) {
      let text;
      try {
        const r = await fetchOriginBuffer(repo.id, 'manifest.json', { maxBytes: MAX_MANIFEST_BYTES });
        if (r.status !== 200) {
          throw new SourceUnavailableError('manifest_read_failed', {
            repo: repo.id, label: repo.label, domain: repo.domain,
            file: 'manifest.json', originStatus: r.status,
            hint: 'origin did not return the repository manifest',
          });
        }
        text = r.body.toString('utf8');
      } catch (err) {
        if (err instanceof SourceUnavailableError) throw err;
        throw new SourceUnavailableError('manifest_fetch_failed', {
          repo: repo.id, label: repo.label, domain: repo.domain,
          file: 'manifest.json', error: err?.message || String(err),
        });
      }
      docs.push({ repo, doc: parseManifestDocument(text, repo) });
    }
    return aggregateIndex(docs, { maxPackageBytes });
  }

  async function handleTarball(req, res, tb, baseUrl) {
    const repo = REPO_LIST.find((r) => r.id === tb.repoId);
    if (!repo) {
      return sendJson(res, 400, {
        ok: false, error: 'unknown_repo', code: 'UNKNOWN_REPO',
        repo: tb.repoId, knownRepos: REPO_LIST.map((r) => r.id),
      });
    }
    if (!isTgzFileName(tb.file)) {
      return sendJson(res, 400, {
        ok: false, error: 'invalid_tarball_name', code: 'INVALID_TARBALL_NAME',
        repo: repo.id, file: tb.file, hint: 'pinned links only address flat *.tgz files',
      });
    }

    let r;
    try {
      r = await fetchOriginBuffer(repo.id, tb.file, { maxBytes: maxPackageBytes });
    } catch (err) {
      log({ evt: 'tarball-fetch-error', repo: repo.id, file: tb.file, error: err?.message || String(err) });
      return sendJson(res, 502, {
        ok: false, error: 'origin_fetch_failed', code: 'ORIGIN_FETCH_FAILED',
        repo: repo.id, file: tb.file, pinnedSha256: tb.sha256, detail: err?.message || String(err),
      });
    }

    if (r.tooLarge) {
      log({ evt: 'tarball-too-large', repo: repo.id, file: tb.file, contentLength: r.contentLength, max: maxPackageBytes });
      return sendJson(res, 413, {
        ok: false,
        error: 'package_too_large',
        code: 'PACKAGE_EXCEEDS_8MIB',
        message: `单包超过 ${maxPackageBytes} 字节（8 MiB）上限，拒绝交付。`,
        maxPackageBytes,
        contentLength: r.contentLength ?? null,
        repo: repo.id, file: tb.file, pinnedSha256: tb.sha256,
      });
    }

    if (r.status !== 200) {
      const notFound = r.status === 404;
      log({ evt: 'tarball-origin-status', repo: repo.id, file: tb.file, status: r.status });
      return sendJson(res, notFound ? 404 : 502, {
        ok: false,
        error: notFound ? 'pinned_artifact_not_found' : 'origin_error',
        code: notFound ? 'PINNED_ARTIFACT_NOT_FOUND' : 'ORIGIN_ERROR',
        message: notFound
          ? '旧链接绑定的包文件在该包库中已不存在，无法交付与原摘要相符的包。'
          : '源站取件失败，无法核验并交付该固定链接。',
        repo: repo.id, file: tb.file, pinnedSha256: tb.sha256, originStatus: r.status,
        originDetail: r.body?.toString('utf8').slice(0, 400) || null,
      });
    }

    const actual = sha256Hex(r.body);
    if (actual !== tb.sha256) {
      // The immutable pin does not match the current source bytes: refuse to
      // deliver the replacement. This is the core "old link stays pinned" rule.
      log({ evt: 'pinned-digest-mismatch', repo: repo.id, file: tb.file, pinned: tb.sha256, actual });
      return sendJson(res, 409, {
        ok: false,
        error: 'pinned_digest_mismatch',
        code: 'PINNED_DIGEST_MISMATCH',
        message: '源站已换包：旧链接绑定的 SHA-256 与当前包不一致。该链接只交付与原摘要相符的包，因此明确拒绝交付当前内容。',
        repo: repo.id,
        file: tb.file,
        pinnedSha256: tb.sha256,
        actualSha256: actual,
        hint: '请改用最新索引中的新 tarball 链接（绑定新摘要）安装新版本。',
      });
    }

    res.writeHead(200, {
      'content-type': 'application/gzip',
      'content-length': r.body.length,
      'x-registry-repo': repo.id,
      'x-registry-pinned-sha256': tb.sha256,
      'x-registry-verified-sha256': actual,
      'x-registry-bytes': String(r.body.length),
      'cache-control': 'no-store',
    });
    res.end(r.body);
    log({ evt: 'tarball-delivered', repo: repo.id, file: tb.file, bytes: r.body.length, sha256: actual });
    return true;
  }

  return async function registryRouter(req, res, url) {
    const pathname = url.pathname || '/';
    if (pathname !== REGISTRY_PREFIX && !pathname.startsWith(`${REGISTRY_PREFIX}/`)) return false;
    const method = req.method || 'GET';
    const baseUrl = requestBaseUrl(req);

    try {
      if (method === 'GET' && pathname === `${REGISTRY_PREFIX}/-/ping`) {
        return sendJson(res, 200, {
          ok: true, service: 'shared-readonly-npm-registry', prefix: REGISTRY_PREFIX,
          time: new Date().toISOString(),
        });
      }

      if (method === 'POST' && pathname === `${REGISTRY_PREFIX}/admin/reindex`) {
        const idx = await buildIndex();
        log({ evt: 'admin-reindex', installable: idx.installable.length, conflicts: idx.conflicts.length });
        return sendJson(res, 200, {
          ok: true, reindexed: true, generatedAt: idx.generatedAt,
          counts: idx.counts, conflicts: idx.conflicts.map((c) => ({ name: c.name, version: c.version })),
        });
      }

      if (method === 'GET' && (pathname === REGISTRY_PREFIX || pathname === `${REGISTRY_PREFIX}/`)) {
        return sendJson(res, 200, {
          service: 'shared-readonly-npm-registry',
          note: 'One read-only npm registry aggregating repo-a and repo-b. Configure npm registry to this URL + /registry/.',
          baseUrl: `${baseUrl}${REGISTRY_PREFIX}`,
          endpoints: [
            'GET /registry/-/ping',
            'GET /registry/index',
            'POST /registry/admin/reindex',
            'GET /registry/<unscoped-package-name>',
            'GET /registry/<name>/<version>',
            'GET /registry/tarball/<repo:a|b>/<sha256>/<file>.tgz',
          ],
        });
      }

      if (method === 'GET' && pathname === `${REGISTRY_PREFIX}/index`) {
        // Rebuild from the two manifests on every request; ?refresh=1 is
        // accepted for convenience but is now the default behavior.
        const idx = await buildIndex();
        return sendJson(res, 200, renderIndexJson(idx, baseUrl));
      }

      const pinned = matchPinnedTarballPath(pathname);
      if (pinned) return handleTarball(req, res, pinned, baseUrl);

      // A /tarball/ link with a shape we cannot parse is an explicit client
      // error (bad repo/digest/file binding), not a generic registry 404.
      if (pathname.startsWith(`${REGISTRY_PREFIX}/tarball/`)) {
        return sendJson(res, 400, {
          ok: false,
          error: 'invalid_pinned_tarball_path',
          code: 'INVALID_PINNED_TARBALL_PATH',
          expected: `${REGISTRY_PREFIX}/tarball/<repo:a|b>/<64-hex-sha256>/<flat-file>.tgz`,
          path: pathname,
        });
      }

      // Package / version routes: /registry/<name>[/<version>]
      const rest = pathname.slice(REGISTRY_PREFIX.length + 1);
      const segments = rest.split('/').filter(Boolean).map((seg) => {
        try { return decodeURIComponent(seg); } catch { return seg; }
      });

      if (segments.length === 1) {
        const name = segments[0];
        if (!isUnscopedName(name)) {
          return sendJson(res, 400, {
            ok: false, error: 'unsupported_package_name', code: 'UNSUPPORTED_NAME',
            name, hint: 'This shared registry currently serves unscoped package names only.',
          });
        }
        const idx = await buildIndex();
        const view = indexByName(idx).get(name);
        if (!view) return sendJson(res, 404, { ok: false, error: 'package_not_found', name });
        return sendJson(res, 200, buildPackument(view, baseUrl, idx.generatedAt));
      }

      if (segments.length === 2) {
        const [name, version] = segments;
        if (!isUnscopedName(name)) {
          return sendJson(res, 400, { ok: false, error: 'unsupported_package_name', name });
        }
        const idx = await buildIndex();
        const view = indexByName(idx).get(name);
        const entry = view?.versions.get(version);
        if (entry) return sendJson(res, 200, versionDoc(entry, baseUrl));
        const conflict = view?.conflicts.get(version);
        if (conflict) {
          return sendJson(res, 404, {
            ok: false,
            error: 'version_removed_due_to_digest_conflict',
            code: 'CONFLICTED_VERSION_NOT_INSTALLABLE',
            name, version,
            message: '该同名同版条目在两个包库中的 SHA-256 不一致，已从可装列表移除；冲突库与摘要如下。',
            conflict,
          });
        }
        return sendJson(res, 404, { ok: false, error: 'version_not_found', name, version });
      }

      return sendJson(res, 404, { ok: false, error: 'registry_not_found', method, path: pathname });
    } catch (err) {
      if (err instanceof SourceUnavailableError) {
        log({ evt: 'source-unavailable', reason: err.reason, details: err.details });
        return sendJson(res, err.status, {
          ok: false,
          error: 'source_unavailable',
          code: err.code,
          reason: err.reason,
          message: `源站不可用：${err.reason}（两个包库的 manifest.json 必须全部可读且可解析）。`,
          details: err.details,
        });
      }
      log({ evt: 'registry-handler-error', error: err?.stack || err?.message || String(err) });
      if (!res.headersSent) {
        return sendJson(res, 500, { ok: false, error: 'registry_internal', detail: String(err?.message || err) });
      }
      try { res.destroy(err); } catch { /* noop */ }
      return true;
    }
  };
}
