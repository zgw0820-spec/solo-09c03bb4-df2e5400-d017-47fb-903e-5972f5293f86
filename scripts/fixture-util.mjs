// Shared deterministic fixture helpers: a minimal ustar tar writer wrapped in
// gzip (real .tgz archives inspectable with `tar tzf`) and hashing/blob utils.
// Used by scripts/gen-fixtures.mjs and scripts/replace-package.mjs so the
// "source replacement" demo builds artifacts with the same archive shape.
import zlib from 'node:zlib';
import crypto from 'node:crypto';

export function sha256Buf(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// Minimal ustar tar writer (single or multiple files) -> gzip Buffer.
// The implementation is intentionally fixed (mtime=0, fixed mode/owner) so the
// same logical content always produces byte-identical archives (needed for the
// cross-repo "same name+version AND same sha256 merges" fixture).
export function makeTarGz(entries) {
  const blocks = [];
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const content = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, 'utf8');
    const header = Buffer.alloc(512);
    name.copy(header, 0, 0, Math.min(name.length, 100));
    header.write('0000644\0', 100, 'ascii'); // mode
    header.write('0000000\0', 108, 'ascii'); // uid
    header.write('0000000\0', 116, 'ascii'); // gid
    header.write(content.length.toString(8).padStart(11, '0') + '\0', 124, 'ascii'); // size
    header.write('00000000000\0', 136, 'ascii'); // mtime (fixed deterministic)
    header.write('        ', 148, 'ascii'); // checksum placeholder (8 spaces)
    header.write('0', 156, 'ascii'); // typeflag: regular file
    Buffer.from('ustar\0').copy(header, 257, 0, 6); // magic
    Buffer.from('00').copy(header, 263, 0, 2); // version
    header.write('pkgbuild', 265, 'utf8'); // uname
    header.write('pkgbuild', 297, 'utf8'); // gname
    let sum = 0;
    for (const b of header) sum += b;
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
    blocks.push(header);
    blocks.push(content);
    const pad = (512 - (content.length % 512)) % 512;
    if (pad) blocks.push(Buffer.alloc(pad));
  }
  blocks.push(Buffer.alloc(1024)); // two zero blocks
  return zlib.gzipSync(Buffer.concat(blocks));
}

// Deterministic pseudo-random bytes (LCG) so large blobs are stable.
export function deterministicBlob(size, seed) {
  const out = Buffer.alloc(size);
  let state = seed >>> 0;
  for (let i = 0; i < size; i += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out[i] = (state >>> 16) & 0xff;
  }
  return out;
}

// Convenience: a tiny npm-shaped package tar with package.json + index.js.
export function packageTar({ name, version, marker, extraFiles = [] }) {
  const pkgJson = JSON.stringify({ name, version, private: true, description: `${name} ${version} fixture` }, null, 2) + '\n';
  const indexJs = `// ${name} ${version} fixture\n`
    + `export const ${camelUpper(name)}_VERSION = ${JSON.stringify(version)};\n`
    + (marker ? `export const ${camelUpper(name)}_MARKER = ${JSON.stringify(marker)};\n` : '')
    + `export function ${camelLower(name)}Ping() { return ${JSON.stringify(`${name}-pong`)}; }\n`;
  return makeTarGz([
    { name: `${name}-${version}/package.json`, content: pkgJson },
    { name: `${name}-${version}/index.js`, content: indexJs },
    ...extraFiles,
  ]);
}

function camelUpper(name) {
  return String(name).replace(/[^a-zA-Z0-9]+(.)/g, (_, c) => c.toUpperCase()).replace(/^[a-z]/, (c) => c.toUpperCase()).replace(/[^A-Za-z0-9]/g, '_');
}

function camelLower(name) {
  const u = camelUpper(name);
  return u.charAt(0).toLowerCase() + u.slice(1);
}
