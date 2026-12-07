#!/usr/bin/env node
// Simulate a source repository replacing a package artifact ("源站换包").
//
// It rebuilds `<name>@<version>` as a NEW deterministic tgz (different marker
// and therefore a different SHA-256), overwrites the same file in one repo's
// data directory, and updates that repo's manifest.json sha256 (plus
// checksums.txt). The registry's old digest-pinned link keeps pointing at the
// same repo+old-digest, so its next delivery attempt must fail with
// PINNED_DIGEST_MISMATCH instead of serving the replacement.
//
// Usage:
//   node scripts/replace-package.mjs [--repo a|b] [--name rotate-pkg]
//                                    [--version 1.0.0] [--data-dir DIR]
//
// Defaults target data/repo-a/rotate-pkg-1.0.0.tgz (the registry demo's
// replacement scenario). In Docker Compose the repo data is bind-mounted from
// ./data, so running this on the host (or `docker compose exec origin node
// scripts/replace-package.mjs`) changes what the origin serves.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { packageTar, sha256Buf } from './fixture-util.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

function parseArgs(argv) {
  const args = { repo: 'a', name: 'rotate-pkg', version: '1.0.0', json: false };
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--repo') args.repo = argv[++i];
    else if (a === '--name') args.name = argv[++i];
    else if (a === '--version') args.version = argv[++i];
    else if (a === '--data-dir') args.dataDir = argv[++i];
    else if (a === '--marker') args.marker = argv[++i];
    else if (a === '--json') args.json = true;
  }
  return args;
}

const args = parseArgs(process.argv);
const repoDir = args.dataDir
  ? path.resolve(args.dataDir)
  : path.join(ROOT, 'data', `repo-${args.repo}`);
const manifestPath = path.join(repoDir, 'manifest.json');

let manifest;
try {
  manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
} catch (err) {
  console.error(`[replace] cannot read/parse ${manifestPath}: ${err.message}`);
  process.exit(1);
}
if (!Array.isArray(manifest.packages)) {
  console.error(`[replace] ${manifestPath} has no packages array`);
  process.exit(1);
}

const entry = manifest.packages.find(
  (p) => p && p.name === args.name && String(p.version) === String(args.version) && String(p.file).endsWith('.tgz'),
);
if (!entry) {
  console.error(`[replace] no tgz entry ${args.name}@${args.version} in ${manifestPath}`);
  process.exit(1);
}

const oldSha = String(entry.sha256 || '').toLowerCase();
const marker = args.marker || `${args.name.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}-${args.version}-V2-REPLACED-MARKER-NEW-DIGEST`;
const newTar = packageTar({ name: args.name, version: args.version, marker });
const newSha = sha256Buf(newTar);

if (newSha === oldSha) {
  console.error('[replace] refusal: replacement artifact has the same digest as the manifest entry');
  process.exit(1);
}

const filePath = path.join(repoDir, entry.file);
fs.writeFileSync(filePath, newTar);
entry.sha256 = newSha;
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');

// Refresh checksums.txt the same way gen-fixtures does (best effort coherence).
try {
  const lines = fs.readdirSync(repoDir)
    .filter((f) => f !== 'checksums.txt')
    .sort()
    .map((f) => `${sha256Buf(fs.readFileSync(path.join(repoDir, f)))}  ${f}`);
  fs.writeFileSync(path.join(repoDir, 'checksums.txt'), lines.join('\n') + '\n');
} catch (err) {
  console.warn(`[replace] could not refresh checksums.txt: ${err.message}`);
}

const result = {
  ok: true,
  repo: args.repo,
  repoDir,
  name: args.name,
  version: args.version,
  file: entry.file,
  bytes: newTar.length,
  marker,
  oldSha256: oldSha,
  newSha256: newSha,
  changed: true,
};
if (args.json) {
  console.log(JSON.stringify(result));
} else {
  console.log('[replace] package replaced (source-side swap):');
  console.log(JSON.stringify(result, null, 2));
}
