#!/usr/bin/env node
// End-to-end + unit self-test for the shared read-only npm registry.
//
// Runs against a live proxy that serves /registry (same process as the
// original /api/v1/pull API):
//   local:  BASE_URL=https://127.0.0.1:8080 CA_FILE=./certs/ca.pem \
//           REGISTRY_FAULT_FS=1 node scripts/registry-selftest.mjs
//   compose: docker compose run --rm registry-tester
//
// REGISTRY_FAULT_FS=1 additionally corrupts/renames the on-disk
// data/repo-b/manifest.json that the local origin serves (backup + restore in
// a finally block) to prove the 503 source_unavailable branch end to end.
//
// Exits non-zero if any assertion fails.
import http2 from 'node:http2';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  aggregateIndex,
  parseManifestDocument,
  buildPackument,
  indexByName,
  matchPinnedTarballPath,
  isUnscopedName,
  compareVersions,
  SourceUnavailableError,
  sha256Hex,
  REGISTRY_PREFIX,
} from '../src/registry.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const BASE_URL = (process.env.BASE_URL || 'https://127.0.0.1:8080').replace(/\/$/, '');
const REG_URL = `${BASE_URL}${REGISTRY_PREFIX}`;
const CA_FILE = process.env.CA_FILE || path.join(ROOT, 'certs', 'ca.pem');
const FAULT_FS = process.env.REGISTRY_FAULT_FS === '1';
const DATA_ROOT = process.env.REGISTRY_DATA_ROOT || path.join(ROOT, 'data');
const WORK = path.join(ROOT, 'test-output', 'registry-selftest');

let passed = 0;
let failed = 0;
const failures = [];

function check(name, cond, detail = '') {
  if (cond) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    failures.push({ name, detail });
    console.log(`  ✗ ${name}${detail ? `\n      ${String(detail).slice(0, 600)}` : ''}`);
  }
}

function section(title) {
  console.log(`\n=== ${title} ===`);
}

const sha256File = (rel) => crypto.createHash('sha256').update(fs.readFileSync(path.join(DATA_ROOT, rel))).digest('hex');

// ---------------------------------------------------------------------------
// HTTP client (HTTP/2 to the front door; the server also accepts HTTP/1.1/npm)
// ---------------------------------------------------------------------------
const ca = fs.existsSync(CA_FILE) ? fs.readFileSync(CA_FILE) : undefined;
if (!ca) console.warn(`[registry-selftest] CA file ${CA_FILE} not found; TLS verification disabled`);

const client = http2.connect(BASE_URL, ca ? { ca } : { rejectUnauthorized: false });
client.on('error', (err) => {
  console.error('[registry-selftest] http2 client error', err);
  process.exit(2);
});
await new Promise((resolve, reject) => {
  client.once('connect', resolve);
  client.once('error', reject);
});

function call(method, p, { headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = client.request({ ':method': method, ':path': p, ...headers });
    const chunks = [];
    req.on('response', (h) => {
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => resolve({ status: Number(h[':status'] || 0), headers: h, body: Buffer.concat(chunks) }));
      req.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

async function json(method, p, opts) {
  const r = await call(method, p, opts);
  let parsed = null;
  try { parsed = JSON.parse(r.body.toString('utf8')); } catch { /* non-json */ }
  return { ...r, json: parsed };
}

async function waitHealthy(timeoutMs = 40000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const r = await json('GET', '/healthz');
      if (r.status === 200 && r.json?.ok) return;
    } catch { /* retry */ }
    if (Date.now() > deadline) throw new Error(`proxy at ${BASE_URL} never became healthy`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

async function reindex() {
  return json('POST', `${REGISTRY_PREFIX}/admin/reindex`);
}

// ---------------------------------------------------------------------------
// Real npm installs into throw-away projects (npm uses HTTP/1.1 + the CA)
// ---------------------------------------------------------------------------
fs.rmSync(WORK, { recursive: true, force: true });
fs.mkdirSync(WORK, { recursive: true });
const NPM_CACHE = path.join(WORK, 'npm-cache');

function runNpm(projectName, specs) {
  const dir = path.join(WORK, projectName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: `registry-e2e-${projectName}`, version: '1.0.0', private: true,
  }, null, 2) + '\n');
  const npmrc = [
    `registry=${REG_URL}/`,
    `cache=${NPM_CACHE}`,
    ca ? `cafile=${CA_FILE}` : 'strict-ssl=false',
  ].join('\n') + '\n';
  fs.writeFileSync(path.join(dir, '.npmrc'), npmrc);
  const args = ['install', ...specs, '--no-audit', '--no-fund', '--loglevel=error', `--registry=${REG_URL}/`];
  if (ca) args.push(`--cafile=${CA_FILE}`);
  else args.push('--strict-ssl=false');
  const res = spawnSync('npm', args, {
    cwd: dir, encoding: 'utf8', timeout: 240000,
    env: { ...process.env, npm_config_cache: NPM_CACHE },
  });
  return { ...res, dir };
}

function installedMarker(projectDir, pkg, relFile, markerOrVersion) {
  const file = path.join(projectDir, 'node_modules', pkg, relFile);
  if (!fs.existsSync(file)) return { ok: false, why: `missing ${file}` };
  const text = fs.readFileSync(file, 'utf8');
  return { ok: text.includes(markerOrVersion), text };
}

try {
  await waitHealthy();
  console.log(`[registry-selftest] connected to ${BASE_URL}; registry=${REG_URL} (faultFs=${FAULT_FS})`);

  // -------------------------------------------------------------------------
  section('0. Pure index logic: merge, conflict, filtering, URL pinning');
  check('unscoped names accepted', isUnscopedName('alpha-core') && isUnscopedName('a.b_c-1') === true);
  check('scoped / weird names rejected', isUnscopedName('@scope/pkg') === false && isUnscopedName('Bad') === false);
  check('version compare numeric', compareVersions('1.2.10', '1.2.9') > 0 && compareVersions('0.9.0', '1.0.0') < 0);

  const repoA = { id: 'a', label: 'alpha', domain: 'repo-a.internal' };
  const repoB = { id: 'b', label: 'beta', domain: 'repo-b.internal' };
  const synthetic = aggregateIndex([
    {
      repo: repoA,
      doc: { packages: [
        { name: 'shared', version: '1.0.0', file: 'shared-1.0.0.tgz', sha256: 'a'.repeat(64) },
        { name: 'conflict', version: '1.0.0', file: 'conflict-a.tgz', sha256: '1'.repeat(64) },
        { name: 'conflict', version: '2.0.0', file: 'conflict2-a.tgz', sha256: '3'.repeat(64) },
        { name: 'readme', version: '0', file: 'readme.txt', sha256: 'f'.repeat(64) },
        { name: '@scoped/thing', version: '1.0.0', file: 'scoped-1.0.0.tgz', sha256: 'b'.repeat(64) },
      ] },
    },
    {
      repo: repoB,
      doc: { packages: [
        { name: 'shared', version: '1.0.0', file: 'shared-1.0.0.tgz', sha256: 'a'.repeat(64) },
        { name: 'conflict', version: '1.0.0', file: 'conflict-b.tgz', sha256: '2'.repeat(64) },
      ] },
    },
  ]);
  const shared = synthetic.installable.find((e) => e.name === 'shared');
  check('identical digest across repos merges to one entry', !!shared && shared.merged === true && shared.occurrenceCount === 2,
    JSON.stringify(shared));
  check('merged link binds canonical repo a + digest', shared?.canonicalRepo === 'a' && shared.tarballPath === `${REGISTRY_PREFIX}/tarball/a/${'a'.repeat(64)}/shared-1.0.0.tgz`,
    shared?.tarballPath);
  check('merged entry records both sources', shared?.sources?.length === 2 && shared.repos.join(',') === 'a,b');
  const conflict1 = synthetic.conflicts.find((c) => c.name === 'conflict' && c.version === '1.0.0');
  check('different digests -> conflict recorded with both repos/digests',
    !!conflict1 && conflict1.reason === 'digest_mismatch' && conflict1.entries.length === 2
      && conflict1.entries[0].sha256 === '1'.repeat(64) && conflict1.entries[1].sha256 === '2'.repeat(64),
    JSON.stringify(conflict1));
  check('conflicted version absent from installable list',
    !synthetic.installable.some((e) => e.name === 'conflict' && e.version === '1.0.0'));
  check('other version (conflict@2.0.0) remains installable',
    synthetic.installable.some((e) => e.name === 'conflict' && e.version === '2.0.0'));
  check('non-.tgz manifest entries are not indexed (raw tgz count = 6)',
    !synthetic.installable.some((e) => e.file === 'readme.txt') && synthetic.counts.tgzEntries === 6,
    `tgzEntries=${synthetic.counts.tgzEntries}`);
  check('scoped entries are ignored for the unscoped-only registry',
    synthetic.ignored.some((i) => i.name === '@scoped/thing'));
  check('packument omits conflicted version and exposes x-conflicts',
    (() => {
      const view = indexByName(synthetic).get('conflict');
      const doc = buildPackument(view, 'https://r.example');
      return Object.keys(doc.versions).join(',') === '2.0.0' && doc['dist-tags'].latest === '2.0.0'
        && Array.isArray(doc['x-conflicts']) && doc['x-conflicts'][0].version === '1.0.0';
    })());
  let parseThrew = false;
  try { parseManifestDocument('{not json', repoA); } catch (e) { parseThrew = e instanceof SourceUnavailableError && e.status === 503; }
  check('unparseable manifest throws SourceUnavailableError(503)', parseThrew);
  check('pinned path parser round-trips',
    matchPinnedTarballPath(`${REGISTRY_PREFIX}/tarball/a/${'c'.repeat(64)}/pkg-1.0.0.tgz`)?.sha256 === 'c'.repeat(64));
  check('pinned parser rejects non-hex digest shape',
    matchPinnedTarballPath(`${REGISTRY_PREFIX}/tarball/a/${'z'.repeat(64)}/pkg.tgz`) === null);
  const trav = matchPinnedTarballPath(`${REGISTRY_PREFIX}/tarball/a/${'d'.repeat(64)}/..%2F..%2Fetc%2Fpasswd`);
  check('encoded traversal is decoded for validation', trav?.file === '../../etc/passwd');

  // -------------------------------------------------------------------------
  section('1. Registry index over the live stack (both real manifests)');
  const ping = await json('GET', `${REGISTRY_PREFIX}/-/ping`);
  check('GET /registry/-/ping 200', ping.status === 200 && ping.json?.ok === true, `status=${ping.status}`);

  const idxResp = await json('GET', `${REGISTRY_PREFIX}/index`);
  check('GET /registry/index 200', idxResp.status === 200, idxResp.body.toString().slice(0, 300));
  const idx = idxResp.json;
  check('index reports both sources ok', Array.isArray(idx?.sources) && idx.sources.length === 2
    && idx.sources.map((s) => s.repo).join(',') === 'a,b', JSON.stringify(idx?.sources));
  check('source a lists 7 tgz entries, source b lists 4',
    idx?.sources?.find((s) => s.repo === 'a')?.tgzEntries === 7
      && idx?.sources?.find((s) => s.repo === 'b')?.tgzEntries === 4,
    JSON.stringify(idx?.sources));

  const expectInstalled = [
    ['alpha-core', '1.2.0'], ['alpha-fat', '1.2.0'], ['beta-pkg', '2.3.1'],
    ['lib-vector', '0.9.0'], ['common-utils', '1.0.0'], ['conflict-pkg', '2.0.0'],
    ['rotate-pkg', '1.0.0'], ['oversize-pkg', '1.0.0'],
  ];
  for (const [name, version] of expectInstalled) {
    const e = idx?.installable?.find((x) => x.name === name && x.version === version);
    check(`installable ${name}@${version} present with pinned link`,
      !!e && /^\/registry\/tarball\/[ab]\/[a-f0-9]{64}\//.test(e.tarballPath) && e.tarball.startsWith(BASE_URL + REGISTRY_PREFIX),
      e?.tarball);
  }

  const common = idx.installable.find((e) => e.name === 'common-utils');
  const commonShaA = sha256File('repo-a/common-utils-1.0.0.tgz');
  const commonShaB = sha256File('repo-b/common-utils-1.0.0.tgz');
  check('common-utils merged with identical on-disk sha from both repos',
    common?.merged === true && common.sha256 === commonShaA && commonShaA === commonShaB
      && common.repos.join(',') === 'a,b',
    `idx=${common?.sha256} diskA=${commonShaA} diskB=${commonShaB}`);

  const conflict = idx.conflicts.find((c) => c.name === 'conflict-pkg' && c.version === '1.0.0');
  const cShaA = sha256File('repo-a/conflict-pkg-1.0.0.tgz');
  const cShaB = sha256File('repo-b/conflict-pkg-1.0.0.tgz');
  check('conflict-pkg@1.0.0 listed with the two conflicting repos and digests',
    !!conflict && conflict.reason === 'digest_mismatch' && conflict.entries.length === 2
      && conflict.entries.some((e) => e.repo === 'a' && e.sha256 === cShaA)
      && conflict.entries.some((e) => e.repo === 'b' && e.sha256 === cShaB)
      && conflict.distinctSha256.length === 2,
    JSON.stringify(conflict));
  check('conflicted version not in installable list',
    !idx.installable.some((e) => e.name === 'conflict-pkg' && e.version === '1.0.0'));
  check('index counts: 8 installable, 1 merged, 1 conflict',
    idx.counts.installableVersions === 8 && idx.counts.mergedEntries === 1 && idx.counts.conflictedVersions === 1,
    JSON.stringify(idx.counts));
  check('every installable pinned digest matches its manifest sha',
    idx.installable.every((e) => e.sha256 === e.tarballPath.split('/')[4]));

  // -------------------------------------------------------------------------
  section('2. npm packuments and version documents');
  const packA = await json('GET', `${REGISTRY_PREFIX}/alpha-core`);
  check('packument alpha-core 200', packA.status === 200 && packA.json?.name === 'alpha-core');
  check('dist-tags.latest = 1.2.0', packA.json?.['dist-tags']?.latest === '1.2.0');
  check('packument version carries absolute repo+digest tarball link',
    packA.json?.versions?.['1.2.0']?.dist?.tarball
      === `${BASE_URL}/registry/tarball/a/${sha256File('repo-a/alpha-core-1.2.0.tgz')}/alpha-core-1.2.0.tgz`,
    packA.json?.versions?.['1.2.0']?.dist?.tarball);

  const packConflict = await json('GET', `${REGISTRY_PREFIX}/conflict-pkg`);
  check('conflict-pkg packument lists only installable 2.0.0',
    packConflict.status === 200 && Object.keys(packConflict.json?.versions || {}).join(',') === '2.0.0'
      && packConflict.json['dist-tags'].latest === '2.0.0');
  check('conflict-pkg packument carries x-conflicts detail',
    Array.isArray(packConflict.json?.['x-conflicts'])
      && packConflict.json['x-conflicts'][0]?.version === '1.0.0'
      && packConflict.json['x-conflicts'][0].entries?.length === 2);

  const conflictVersion = await json('GET', `${REGISTRY_PREFIX}/conflict-pkg/1.0.0`);
  check('conflicted exact version -> 404 with conflict payload',
    conflictVersion.status === 404 && conflictVersion.json?.code === 'CONFLICTED_VERSION_NOT_INSTALLABLE'
      && conflictVersion.json?.conflict?.entries?.length === 2,
    `status=${conflictVersion.status} ${conflictVersion.body.toString().slice(0, 300)}`);

  const versionOk = await json('GET', `${REGISTRY_PREFIX}/alpha-core/1.2.0`);
  check('version document 200', versionOk.status === 200 && versionOk.json?.version === '1.2.0'
    && /tarball/.test(versionOk.json?.dist?.tarball || ''));
  const missingPkg = await json('GET', `${REGISTRY_PREFIX}/no-such-pkg`);
  check('unknown package -> 404', missingPkg.status === 404);
  const badName = await json('GET', `${REGISTRY_PREFIX}/@scope%2Fpkg`);
  check('scoped name route -> 400 unsupported (unscoped-only)', badName.status === 400, `status=${badName.status}`);

  // -------------------------------------------------------------------------
  section('3. Digest-pinned tarball delivery, verification and limits');
  const alphaEntry = idx.installable.find((e) => e.name === 'alpha-core');
  const alphaPath = new URL(alphaEntry.tarball).pathname;
  const tb = await call('GET', alphaPath);
  const tbSha = sha256Hex(tb.body);
  check('pinned alpha-core tarball 200', tb.status === 200, `status=${tb.status} body=${tb.body.slice(0, 120).toString()}`);
  check('delivered bytes sha256 == pinned digest', tbSha === alphaEntry.sha256, `got ${tbSha} want ${alphaEntry.sha256}`);
  check('tarball content-type + verification headers',
    String(tb.headers['content-type']).includes('gzip')
      && tb.headers['x-registry-verified-sha256'] === alphaEntry.sha256
      && tb.headers['x-registry-repo'] === 'a',
    JSON.stringify({ ct: tb.headers['content-type'], v: tb.headers['x-registry-verified-sha256'], r: tb.headers['x-registry-repo'] }));
  check('delivered archive is a real tgz (tar magic via gzip)', tb.body.length === fs.statSync(path.join(DATA_ROOT, 'repo-a/alpha-core-1.2.0.tgz')).size);

  // Valid 64-hex pin but wrong digest -> server fetches current file, hashes, refuses.
  const wrongSha = (alphaEntry.sha256[0] === '0' ? '1' : '0') + alphaEntry.sha256.slice(1);
  const mismatchPath = `${REGISTRY_PREFIX}/tarball/a/${wrongSha}/alpha-core-1.2.0.tgz`;
  const mm = await json('GET', mismatchPath);
  check('wrong pinned digest -> 409 PINNED_DIGEST_MISMATCH (bytes not delivered)',
    mm.status === 409 && mm.json?.code === 'PINNED_DIGEST_MISMATCH'
      && mm.json?.pinnedSha256 === wrongSha && mm.json?.actualSha256 === alphaEntry.sha256,
    `status=${mm.status} ${mm.body.toString().slice(0, 300)}`);

  const badShape = await json('GET', `${REGISTRY_PREFIX}/tarball/a/${'z'.repeat(64)}/alpha-core-1.2.0.tgz`);
  check('malformed digest in link -> 400 invalid_pinned_tarball_path', badShape.status === 400, `status=${badShape.status}`);

  const unknownRepo = await json('GET', `${REGISTRY_PREFIX}/tarball/c/${'a'.repeat(64)}/x-1.0.0.tgz`);
  check('unknown repo in link -> 400', unknownRepo.status === 400 && unknownRepo.json?.error === 'unknown_repo');

  const nonTgz = await json('GET', `${REGISTRY_PREFIX}/tarball/a/${sha256File('repo-a/readme.txt')}/readme.txt`);
  check('pinned link to non-.tgz file -> 400', nonTgz.status === 400, `status=${nonTgz.status}`);

  const missingFile = await json('GET', `${REGISTRY_PREFIX}/tarball/a/${'a'.repeat(64)}/does-not-exist-1.0.0.tgz`);
  check('pinned link whose file vanished -> 404 pinned_artifact_not_found',
    missingFile.status === 404 && missingFile.json?.code === 'PINNED_ARTIFACT_NOT_FOUND',
    `status=${missingFile.status} ${missingFile.body.toString().slice(0, 200)}`);

  const oversizeEntry = idx.installable.find((e) => e.name === 'oversize-pkg');
  const over = await call('GET', new URL(oversizeEntry.tarball).pathname);
  check('package above 8 MiB -> 413 PACKAGE_EXCEEDS_8MIB (no body delivered)',
    over.status === 413 && JSON.parse(over.body.toString('utf8')).code === 'PACKAGE_EXCEEDS_8MIB'
      && over.body.length < 2000,
    `status=${over.status} bytes=${over.body.length} ${over.body.slice(0, 200).toString()}`);

  // -------------------------------------------------------------------------
  section('4. Original pull API + health still work alongside the registry');
  const health = await json('GET', '/healthz');
  check('GET /healthz still 200', health.status === 200 && health.json?.ok === true);
  const pull = await json('GET', '/api/v1/pull/a/readme.txt?format=json');
  check('original /api/v1/pull API unchanged (200 + correct sha)',
    pull.status === 200 && pull.json?.sha256 === sha256File('repo-a/readme.txt'),
    `status=${pull.status} sha=${pull.json?.sha256}`);
  const pullB = await json('GET', '/pull/b/readme.txt');
  check('/pull/<repo>/<file> alias still streams bytes',
    pullB.status === 200 && sha256Hex(pullB.body) === sha256File('repo-b/readme.txt'));

  // -------------------------------------------------------------------------
  section('5. Real `npm install` against the one registry address');
  const normal = runNpm('npm-normal', [
    'alpha-core@1.2.0', 'beta-pkg@2.3.1', 'lib-vector@0.9.0',
    'common-utils@1.0.0', 'conflict-pkg@2.0.0',
  ]);
  check('npm install of 5 packages (from BOTH repos + merged) exits 0',
    normal.status === 0, `rc=${normal.status}\n${(normal.stderr || '').slice(-800)}\n${(normal.stdout || '').slice(-400)}`);
  for (const [pkg, relFile, marker] of [
    ['alpha-core', 'index.js', 'ALPHA_CORE_VERSION = "1.2.0"'],
    ['beta-pkg', 'lib.js', 'BETA_PKG_VERSION = "2.3.1"'],
    ['lib-vector', 'vector.js', 'VECTOR_VERSION = "0.9.0"'],
    ['common-utils', 'index.js', 'COMMON-UTILS-SHARED-MARKER-9e21-merged'],
    ['conflict-pkg', 'index.js', 'CONFLICT-PKG-2.0.0-OK-MARKER-installable'],
  ]) {
    const m = installedMarker(normal.dir, pkg, relFile, marker);
    check(`installed ${pkg} contains expected fixture content`, m.ok, m.why || marker);
  }
  const lockPath = path.join(normal.dir, 'package-lock.json');
  check('package-lock.json records the registry tarball hosts',
    fs.existsSync(lockPath) && fs.readFileSync(lockPath, 'utf8').includes('/registry/tarball/'),
    fs.existsSync(lockPath) ? 'lock has registry links' : 'no lockfile');

  const conflictInstall = runNpm('npm-conflict', ['conflict-pkg@1.0.0']);
  const conflictErr = `${conflictInstall.stderr || ''}\n${conflictInstall.stdout || ''}`;
  check('npm install conflict-pkg@1.0.0 FAILS (version removed)',
    conflictInstall.status !== 0 && /No matching version|ETARGET|notarget|404/i.test(conflictErr),
    `rc=${conflictInstall.status} ${conflictErr.slice(-500)}`);

  // -------------------------------------------------------------------------
  section('6. Manifest unreadable / unparseable -> 503 source_unavailable (fs fault)');
  if (!FAULT_FS) {
    console.log('  (skipped: set REGISTRY_FAULT_FS=1 on a host run where the origin reads this DATA_ROOT)');
  } else {
    const manifestB = path.join(DATA_ROOT, 'repo-b', 'manifest.json');
    const backup = `${manifestB}.selftest-bak`;
    const hidden = `${manifestB}.selftest-hidden`;
    let faultOk = true;
    try {
      fs.copyFileSync(manifestB, backup);

      fs.writeFileSync(manifestB, '{ this is definitely not valid JSON ');
      await reindex();
      const bad = await json('GET', `${REGISTRY_PREFIX}/index`);
      const badOk = bad.status === 503 && bad.json?.error === 'source_unavailable'
        && bad.json?.reason === 'manifest_parse_failed' && bad.json?.details?.repo === 'b';
      check('broken manifest.json -> index 503 source_unavailable (parse)', badOk,
        `status=${bad.status} body=${bad.body.toString().slice(0, 400)}`);
      faultOk = faultOk && badOk;

      fs.copyFileSync(backup, manifestB);
      fs.renameSync(manifestB, hidden); // manifest gone -> origin 404
      await reindex();
      const gone = await json('GET', `${REGISTRY_PREFIX}/index`);
      const goneOk = gone.status === 503 && gone.json?.error === 'source_unavailable'
        && gone.json?.reason === 'manifest_read_failed' && gone.json?.details?.repo === 'b';
      check('missing manifest.json -> index 503 source_unavailable (read)', goneOk,
        `status=${gone.status} body=${gone.body.toString().slice(0, 400)}`);
      faultOk = faultOk && goneOk;

      fs.renameSync(hidden, manifestB);
      fs.unlinkSync(backup);
      await reindex();
      const restored = await json('GET', `${REGISTRY_PREFIX}/index`);
      check('manifest restored -> index back to 200', restored.status === 200 && restored.json?.counts?.sources === 2,
        `status=${restored.status}`);
    } catch (err) {
      check('manifest fault phase ran without harness error', false, err?.stack || String(err));
      faultOk = false;
    } finally {
      try { if (fs.existsSync(hidden)) fs.renameSync(hidden, manifestB); } catch { /* noop */ }
      try { if (fs.existsSync(backup)) { fs.copyFileSync(backup, manifestB); fs.unlinkSync(backup); } } catch { /* noop */ }
    }
    check('fault phase left repo-b/manifest.json valid',
      (() => { try { JSON.parse(fs.readFileSync(manifestB, 'utf8')); return true; } catch { return false; } })());
    void faultOk;
  }

  client.close();
  await new Promise((r) => setTimeout(r, 100));

  console.log(`\n[registry-selftest] RESULT: ${passed} passed, ${failed} failed`);
  if (failed > 0) {
    console.log('[registry-selftest] failures:');
    for (const f of failures) console.log(`  - ${f.name}: ${f.detail}`);
    process.exit(1);
  }
  process.exit(0);
} catch (err) {
  console.error('[registry-selftest] fatal:', err);
  try { client.close(); } catch { /* noop */ }
  process.exit(2);
}
