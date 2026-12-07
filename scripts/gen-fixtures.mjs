#!/usr/bin/env node
// Generate deterministic fixture "packages" for the two internal repos.
// The .tgz files are real (ustar) gzip tar archives, so they can be inspected
// with `tar tzf`. Idempotent: overwrites the data/ tree contents.
//
// Besides the original HTTP/2 proxy fixtures, this now generates the scenarios
// required by the shared read-only npm registry:
//   * common-utils@1.0.0  — byte-identical tgz in BOTH repos (same sha256 -> merge)
//   * conflict-pkg@1.0.0  — same name+version in both repos, DIFFERENT content
//                           (different sha256 -> version removed + conflict listed)
//   * conflict-pkg@2.0.0  — installable other version of the conflicted package
//   * rotate-pkg@1.0.0    — replacement target; scripts/replace-package.mjs swaps it
//   * oversize-pkg@1.0.0  — ~8.06 MiB tgz (> 8 MiB registry cap -> 413)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTarGz, deterministicBlob, sha256Buf, packageTar } from './fixture-util.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.join(ROOT, 'data');

// Backwards-compatible local alias used by the manifest builders below.
const sha256 = sha256Buf;

function writeRepo(dir, files) {
  fs.mkdirSync(dir, { recursive: true });
  const checksums = [];
  for (const [name, content] of Object.entries(files)) {
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(content);
    fs.writeFileSync(path.join(dir, name), buf);
    checksums.push(`${sha256(buf)}  ${name}`);
  }
  fs.writeFileSync(path.join(dir, 'checksums.txt'), checksums.join('\n') + '\n');
  return checksums;
}

const readmeA = [
  'Internal package repository ALPHA',
  'Domain: repo-a.internal',
  'Marker: ALPHA-README-MARKER-7f3a-9c21',
  '',
  'This is a local fixture repository served by the demo HTTPS/HTTP2 origin.',
  'Files are read-only; the pull proxy only issues GET requests.',
  '',
  'It also backs the shared read-only npm registry at /registry (src/registry.js).',
].join('\n') + '\n';

const readmeB = [
  'Internal package repository BETA',
  'Domain: repo-b.internal',
  'Marker: BETA-README-MARKER-9c21-4b88',
  '',
  'This is the second internal package repository, sharing the origin IP and',
  'the same TLS certificate SAN with repo-a.internal (connection coalescing).',
  '',
  'It also backs the shared read-only npm registry at /registry (src/registry.js).',
].join('\n') + '\n';

const alphaCoreTar = makeTarGz([
  {
    name: 'alpha-core-1.2.0/package.json',
    content: JSON.stringify({ name: 'alpha-core', version: '1.2.0', private: true, description: 'alpha core package fixture' }, null, 2) + '\n',
  },
  {
    name: 'alpha-core-1.2.0/index.js',
    content: '// alpha-core 1.2.0 fixture\nexport const ALPHA_CORE_VERSION = "1.2.0";\nexport function alphaPing() { return "alpha-pong"; }\n',
  },
]);

const alphaFatTar = makeTarGz([
  {
    name: 'alpha-fat-1.2.0/package.json',
    content: JSON.stringify({ name: 'alpha-fat', version: '1.2.0' }, null, 2) + '\n',
  },
  { name: 'alpha-fat-1.2.0/bundle.bin', content: deterministicBlob(131072, 0xa11a) },
]);

const betaPkgTar = makeTarGz([
  {
    name: 'beta-pkg-2.3.1/package.json',
    content: JSON.stringify({ name: 'beta-pkg', version: '2.3.1', private: true }, null, 2) + '\n',
  },
  {
    name: 'beta-pkg-2.3.1/lib.js',
    content: '// beta-pkg 2.3.1 fixture\nexport const BETA_PKG_VERSION = "2.3.1";\n',
  },
]);

const libVectorTar = makeTarGz([
  {
    name: 'lib-vector-0.9.0/package.json',
    content: JSON.stringify({ name: 'lib-vector', version: '0.9.0' }, null, 2) + '\n',
  },
  {
    name: 'lib-vector-0.9.0/vector.js',
    content: '// lib-vector 0.9.0 fixture\nexport const VECTOR_VERSION = "0.9.0";\n',
  },
]);

// --- npm registry cross-repo scenarios -------------------------------------

// Identical bytes in BOTH repos -> same name@version + same sha256 -> merge.
const commonUtilsTar = packageTar({
  name: 'common-utils',
  version: '1.0.0',
  marker: 'COMMON-UTILS-SHARED-MARKER-9e21-merged',
});

// Same name+version, different payloads in the two repos -> digest conflict.
const conflictPkgA1Tar = packageTar({
  name: 'conflict-pkg',
  version: '1.0.0',
  marker: 'CONFLICT-PKG-1.0.0-A-MARKER-alpha-digest',
});
const conflictPkgB1Tar = packageTar({
  name: 'conflict-pkg',
  version: '1.0.0',
  marker: 'CONFLICT-PKG-1.0.0-B-MARKER-beta-digest-different',
});

// A healthy other version of the conflicted package (only in repo-a).
const conflictPkg2Tar = packageTar({
  name: 'conflict-pkg',
  version: '2.0.0',
  marker: 'CONFLICT-PKG-2.0.0-OK-MARKER-installable',
});

// Replacement target: the demo captures the D1 pinned link, then
// scripts/replace-package.mjs overwrites this artifact with a D2 build.
const rotatePkgV1Tar = packageTar({
  name: 'rotate-pkg',
  version: '1.0.0',
  marker: 'ROTATE-PKG-V1-ORIGINAL-MARKER-D1',
});

// Just over the 8 MiB tarball cap (8 MiB + 64 KiB of incompressible blob).
const OVERSIZE_PAYLOAD = 8 * 1024 * 1024 + 64 * 1024;
const oversizePkgTar = makeTarGz([
  {
    name: 'oversize-pkg-1.0.0/package.json',
    content: JSON.stringify({ name: 'oversize-pkg', version: '1.0.0' }, null, 2) + '\n',
  },
  { name: 'oversize-pkg-1.0.0/big.bin', content: deterministicBlob(OVERSIZE_PAYLOAD, 0x000081be) },
]);

const dirA = path.join(DATA, 'repo-a');
const dirB = path.join(DATA, 'repo-b');

writeRepo(dirA, {
  'readme.txt': readmeA,
  'alpha-core-1.2.0.tgz': alphaCoreTar,
  'alpha-fat-1.2.0.tgz': alphaFatTar,
  'common-utils-1.0.0.tgz': commonUtilsTar,
  'conflict-pkg-1.0.0.tgz': conflictPkgA1Tar,
  'conflict-pkg-2.0.0.tgz': conflictPkg2Tar,
  'rotate-pkg-1.0.0.tgz': rotatePkgV1Tar,
  'oversize-pkg-1.0.0.tgz': oversizePkgTar,
});
writeRepo(dirB, {
  'readme.txt': readmeB,
  'beta-pkg-2.3.1.tgz': betaPkgTar,
  'lib-vector-0.9.0.tgz': libVectorTar,
  'common-utils-1.0.0.tgz': commonUtilsTar, // byte-identical to repo-a copy
  'conflict-pkg-1.0.0.tgz': conflictPkgB1Tar, // different bytes vs repo-a
});

// Manifests reference the generated artifacts with their real checksums.
const manifestA = {
  repo: 'repo-a.internal',
  label: 'alpha',
  generatedBy: 'scripts/gen-fixtures.mjs',
  packages: [
    { name: 'alpha-core', version: '1.2.0', file: 'alpha-core-1.2.0.tgz', sha256: sha256(fs.readFileSync(path.join(dirA, 'alpha-core-1.2.0.tgz'))) },
    { name: 'alpha-fat', version: '1.2.0', file: 'alpha-fat-1.2.0.tgz', sha256: sha256(fs.readFileSync(path.join(dirA, 'alpha-fat-1.2.0.tgz'))) },
    { name: 'common-utils', version: '1.0.0', file: 'common-utils-1.0.0.tgz', sha256: sha256(fs.readFileSync(path.join(dirA, 'common-utils-1.0.0.tgz'))) },
    { name: 'conflict-pkg', version: '1.0.0', file: 'conflict-pkg-1.0.0.tgz', sha256: sha256(fs.readFileSync(path.join(dirA, 'conflict-pkg-1.0.0.tgz'))) },
    { name: 'conflict-pkg', version: '2.0.0', file: 'conflict-pkg-2.0.0.tgz', sha256: sha256(fs.readFileSync(path.join(dirA, 'conflict-pkg-2.0.0.tgz'))) },
    { name: 'rotate-pkg', version: '1.0.0', file: 'rotate-pkg-1.0.0.tgz', sha256: sha256(fs.readFileSync(path.join(dirA, 'rotate-pkg-1.0.0.tgz'))) },
    { name: 'oversize-pkg', version: '1.0.0', file: 'oversize-pkg-1.0.0.tgz', sha256: sha256(fs.readFileSync(path.join(dirA, 'oversize-pkg-1.0.0.tgz'))) },
    { name: 'readme', version: '0', file: 'readme.txt', sha256: sha256(fs.readFileSync(path.join(dirA, 'readme.txt'))) },
  ],
};
fs.writeFileSync(path.join(dirA, 'manifest.json'), JSON.stringify(manifestA, null, 2) + '\n');

const manifestB = {
  repo: 'repo-b.internal',
  label: 'beta',
  generatedBy: 'scripts/gen-fixtures.mjs',
  packages: [
    { name: 'beta-pkg', version: '2.3.1', file: 'beta-pkg-2.3.1.tgz', sha256: sha256(fs.readFileSync(path.join(dirB, 'beta-pkg-2.3.1.tgz'))) },
    { name: 'lib-vector', version: '0.9.0', file: 'lib-vector-0.9.0.tgz', sha256: sha256(fs.readFileSync(path.join(dirB, 'lib-vector-0.9.0.tgz'))) },
    { name: 'common-utils', version: '1.0.0', file: 'common-utils-1.0.0.tgz', sha256: sha256(fs.readFileSync(path.join(dirB, 'common-utils-1.0.0.tgz'))) },
    { name: 'conflict-pkg', version: '1.0.0', file: 'conflict-pkg-1.0.0.tgz', sha256: sha256(fs.readFileSync(path.join(dirB, 'conflict-pkg-1.0.0.tgz'))) },
    { name: 'readme', version: '0', file: 'readme.txt', sha256: sha256(fs.readFileSync(path.join(dirB, 'readme.txt'))) },
  ],
};
fs.writeFileSync(path.join(dirB, 'manifest.json'), JSON.stringify(manifestB, null, 2) + '\n');

// Refresh checksums including manifests.
for (const dir of [dirA, dirB]) {
  const lines = fs.readdirSync(dir)
    .filter((f) => f !== 'checksums.txt')
    .sort()
    .map((f) => `${sha256(fs.readFileSync(path.join(dir, f)))}  ${f}`);
  fs.writeFileSync(path.join(dir, 'checksums.txt'), lines.join('\n') + '\n');
}

console.log('[fixtures] generated:');
for (const dir of [dirA, dirB]) {
  for (const f of fs.readdirSync(dir).sort()) {
    const st = fs.statSync(path.join(dir, f));
    console.log(`  ${path.relative(ROOT, path.join(dir, f))}  ${st.size} bytes`);
  }
}
const commonA = sha256(fs.readFileSync(path.join(dirA, 'common-utils-1.0.0.tgz')));
const commonB = sha256(fs.readFileSync(path.join(dirB, 'common-utils-1.0.0.tgz')));
console.log(`[fixtures] common-utils digest identical across repos: ${commonA === commonB} (${commonA})`);
const conflictA = sha256(fs.readFileSync(path.join(dirA, 'conflict-pkg-1.0.0.tgz')));
const conflictB = sha256(fs.readFileSync(path.join(dirB, 'conflict-pkg-1.0.0.tgz')));
console.log(`[fixtures] conflict-pkg@1.0.0 digests differ: ${conflictA !== conflictB}`);
console.log(`[fixtures]   a=${conflictA}`);
console.log(`[fixtures]   b=${conflictB}`);
