#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# Shared read-only npm registry — end-to-end demo for the two internal repos.
#
# Exercises exactly the scenarios the task asks to be able to try out:
#   1. 正常安装        npm install alpha-core@1.2.0 / beta-pkg@2.3.1 / ...
#                      against the ONE registry address (aggregates repo-a+b,
#                      including the cross-repo identical-digest merge).
#   2. 同版冲突        conflict-pkg@1.0.0 exists in BOTH repos with different
#                      SHA-256 -> removed from the installable list; the index
#                      lists both conflicting repos/digests; npm install fails;
#                      the other version conflict-pkg@2.0.0 installs fine.
#   3. 换包后旧链接    capture the digest-pinned rotate-pkg@1.0.0 link (D1),
#                      replace the source artifact (scripts/replace-package.mjs),
#                      then the OLD link returns 409 PINNED_DIGEST_MISMATCH;
#                      the NEW index link (D2) downloads and installs the new
#                      package; fixtures are restored and the old link works again.
#   4. 清单不可用      corrupt / remove repo-b/manifest.json -> /registry/index
#                      returns 503 source_unavailable; restore -> 200.
#
# Also curls the npm-compatible packument / version / ping APIs and verifies
# every downloaded tarball against its pinned SHA-256.
#
# Usage:
#   ./scripts/registry-demo.sh                         # auto-detect :18080/:8080
#   REGISTRY_BASE_URL=https://127.0.0.1:18080/registry \
#   CA_FILE=$PWD/certs/ca.pem ./scripts/registry-demo.sh
#   SKIP_MANIFEST_FAULT=1 ./scripts/registry-demo.sh   # skip fs mutation phase
#
# Exit code is non-zero if any built-in check fails.
# ---------------------------------------------------------------------------
set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="${WORK_DIR:-$ROOT/test-output/registry-demo}"
NPM_CACHE="$WORK/npm-cache"
mkdir -p "$WORK"

CA_FILE="${CA_FILE:-$ROOT/certs/ca.pem}"
FAIL=0
section() { echo; echo "########################################################################"; echo "# $*"; echo "########################################################################"; }
pass() { echo "  PASS: $*"; }
bad()  { echo "  FAIL: $*"; FAIL=1; }

# Robust JSON helpers (file path + JS expression via env, no argv convention
# dependence across `node -e` versions).
jget() { # <json-file> <expr-using-j>
  JFILE="$1" JEXPR="$2" node -e '
    const j = JSON.parse(require("fs").readFileSync(process.env.JFILE, "utf8"));
    const v = new Function("j", "return (" + process.env.JEXPR + ")")(j);
    process.stdout.write(v === undefined || v === null ? "" : String(v));
  '
}
jassert() { # <json-file> <boolean-expr-using-j>
  JFILE="$1" JEXPR="$2" node -e '
    const j = JSON.parse(require("fs").readFileSync(process.env.JFILE, "utf8"));
    const ok = new Function("j", "return (" + process.env.JEXPR + ")")(j);
    process.exit(ok ? 0 : 1);
  '
}

# ---- Locate the registry (reachability probe ignores TLS for discovery) ----
REG_URL="${REGISTRY_BASE_URL:-${BASE_URL:-}}"
if [[ -n "$REG_URL" ]]; then
  REG_URL="${REG_URL%/}"
  case "$REG_URL" in */registry) ;; *) REG_URL="$REG_URL/registry" ;; esac
else
  for candidate in "https://127.0.0.1:18080/registry" "https://127.0.0.1:8080/registry"; do
    if curl -sk --max-time 3 "$candidate/-/ping" >/dev/null 2>&1; then REG_URL="$candidate"; break; fi
  done
fi
if [[ -z "$REG_URL" ]]; then
  echo "[registry-demo] ERROR: registry not reachable. Start it with:" >&2
  echo "[registry-demo]   docker compose up -d --build   (host URL https://127.0.0.1:18080/registry)" >&2
  echo "[registry-demo]   or: npm run registry:local     (local no-Docker harness)" >&2
  exit 2
fi
ROOT_URL="${REG_URL%/registry}"
echo "[registry-demo] ROOT=$ROOT"
echo "[registry-demo] REG_URL=$REG_URL"

# ---- Choose strict CA verification or demo -k fallback --------------------
CURL_TLS=(-k)
NPM_TLS_ARGS=(--strict-ssl=false)
NPM_RC_LINE="strict-ssl=false"
if [[ -f "$CA_FILE" ]]; then
  if curl -s --cacert "$CA_FILE" --max-time 4 "$REG_URL/-/ping" >/dev/null 2>&1; then
    CURL_TLS=(--cacert "$CA_FILE")
    NPM_TLS_ARGS=(--cafile "$CA_FILE")
    NPM_RC_LINE="cafile=$CA_FILE"
    echo "[registry-demo] TLS: strict with CA $CA_FILE"
  else
    echo "[registry-demo] WARNING: $CA_FILE does not trust the server certificate;"
    echo "[registry-demo]          falling back to curl -k / npm strict-ssl=false (demo only)."
    echo "[registry-demo]          For strict Compose checks: docker compose cp proxy:/app/certs/ca.pem certs/ca.pem"
  fi
else
  echo "[registry-demo] CA not found ($CA_FILE); using curl -k / npm strict-ssl=false"
fi

# Wait for the front door.
for i in $(seq 1 60); do
  if curl -s "${CURL_TLS[@]}" --max-time 2 "$ROOT_URL/healthz" >/dev/null 2>&1; then break; fi
  sleep 0.5
done

curl_get() { # url outfile -> prints http code
  curl -s "${CURL_TLS[@]}" --max-time 120 -o "$2" -w '%{http_code}' "$1"
}

# Run npm in a fresh project directory (the install MUST run with cwd=$dir so
# node_modules/package.json/.npmrc all live in the throw-away project).
npm_project() { # dir spec...
  local dir="$1"; shift
  rm -rf "$dir"; mkdir -p "$dir"
  cat > "$dir/package.json" <<'JSON'
{ "name": "registry-demo-consumer", "version": "1.0.0", "private": true }
JSON
  cat > "$dir/.npmrc" <<NPMRC
registry=${REG_URL}/
cache=${NPM_CACHE}
${NPM_RC_LINE}
NPMRC
  ( cd "$dir" && npm install "$@" --no-audit --no-fund --loglevel=error \
      --registry="${REG_URL}/" "${NPM_TLS_ARGS[@]}" \
      > "$dir/npm-install.log" 2>&1 )
  return $?
}

verify_markers() { # dir ; checks arrive on stdin as pkg|relfile|marker
  local dir="$1" bad=0
  while IFS='|' read -r pkg rel marker; do
    [[ -z "$pkg" ]] && continue
    local f="$dir/node_modules/$pkg/$rel"
    if [[ -f "$f" ]] && grep -Fq "$marker" "$f"; then
      pass "npm-installed $pkg: $rel contains marker"
    else
      bad "npm-installed $pkg: marker '$marker' not found in $f"
      bad=1
    fi
  done
  return $bad
}

# Restore the repo manifest/data if this script is interrupted mid fault-phase.
MANIFEST_B="$ROOT/data/repo-b/manifest.json"
MANIFEST_B_BAK="$WORK/manifest-b.backup.json"
restore_manifest_fault() { [[ -f "$MANIFEST_B_BAK" ]] && cp "$MANIFEST_B_BAK" "$MANIFEST_B" 2>/dev/null || true; }
trap restore_manifest_fault EXIT

# ===========================================================================
section "场景 1/4：索引回包 —— 两库 manifest 聚合、相同摘要合并、冲突列出"
# ===========================================================================
curl -s "${CURL_TLS[@]}" -X POST "$REG_URL/admin/reindex" -o "$WORK/reindex.json" -w 'POST /registry/admin/reindex -> HTTP %{http_code}\n'
IDX_CODE="$(curl_get "$REG_URL/index" "$WORK/index.json")"
echo "GET /registry/index -> HTTP $IDX_CODE (saved $WORK/index.json)"
[[ "$IDX_CODE" == "200" ]] && pass "index HTTP 200" || bad "index HTTP $IDX_CODE"

node - "$WORK/index.json" "$ROOT/data" <<'NODE'
const fs = require('fs');
const crypto = require('crypto');
const [,, idxPath, dataRoot] = process.argv;
const idx = JSON.parse(fs.readFileSync(idxPath, 'utf8'));
const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
let bad = 0;
const check = (name, cond, detail='') => { console.log((cond?'  PASS: ':'  FAIL: ')+name+(cond?'':`  ${detail}`)); if(!cond) bad=1; };
check('two sources a,b reported', idx.sources?.map(s=>s.repo).join(',')==='a,b', JSON.stringify(idx.sources));
check('source tgz counts a=7 b=4', idx.sources?.find(s=>s.repo==='a')?.tgzEntries===7 && idx.sources?.find(s=>s.repo==='b')?.tgzEntries===4);
check('counts 8 installable / 1 merged / 1 conflict',
  idx.counts?.installableVersions===8 && idx.counts?.mergedEntries===1 && idx.counts?.conflictedVersions===1,
  JSON.stringify(idx.counts));
const cu = idx.installable.find(e=>e.name==='common-utils'&&e.version==='1.0.0');
const cuA = sha(`${dataRoot}/repo-a/common-utils-1.0.0.tgz`);
const cuB = sha(`${dataRoot}/repo-b/common-utils-1.0.0.tgz`);
check('common-utils@1.0.0 merged with identical sha across repos',
  cu?.merged===true && cu.sha256===cuA && cuA===cuB && cu.repos.join(',')==='a,b',
  `idx=${cu?.sha256} a=${cuA} b=${cuB}`);
const cf = idx.conflicts.find(c=>c.name==='conflict-pkg'&&c.version==='1.0.0');
const cfA = sha(`${dataRoot}/repo-a/conflict-pkg-1.0.0.tgz`);
const cfB = sha(`${dataRoot}/repo-b/conflict-pkg-1.0.0.tgz`);
check('conflict-pkg@1.0.0 lists conflicting repos + digests matching disk',
  cf?.reason==='digest_mismatch' && cf.entries.length===2 &&
  cf.entries.some(e=>e.repo==='a'&&e.sha256===cfA) && cf.entries.some(e=>e.repo==='b'&&e.sha256===cfB),
  JSON.stringify(cf?.entries));
check('conflicted version removed from installable list',
  !idx.installable.some(e=>e.name==='conflict-pkg'&&e.version==='1.0.0'));
check('conflict-pkg@2.0.0 stays installable',
  idx.installable.some(e=>e.name==='conflict-pkg'&&e.version==='2.0.0'));
for (const [n,v] of [['alpha-core','1.2.0'],['alpha-fat','1.2.0'],['beta-pkg','2.3.1'],['lib-vector','0.9.0'],['rotate-pkg','1.0.0'],['oversize-pkg','1.0.0']]) {
  const e = idx.installable.find(x=>x.name===n&&x.version===v);
  check(`pinned link bound to repo+digest for ${n}@${v}`,
    !!e && new RegExp(`^${idx.prefix}/tarball/[ab]/[a-f0-9]{64}/`).test(e.tarballPath) && e.tarball.startsWith('http'),
    e?.tarball);
}
process.exit(bad);
NODE
INDEX_RC=$?
[[ "$INDEX_RC" -eq 0 ]] && pass "index invariants" || bad "index invariants (node checker rc=$INDEX_RC)"

# ===========================================================================
section "场景 2/4：npm 兼容 API 请求（packument / 版本文档 / 固定链接下载）"
# ===========================================================================
curl -s "${CURL_TLS[@]}" "$REG_URL/alpha-core" -o "$WORK/pack-alpha.json"
echo "--- GET /registry/alpha-core (npm packument) ---"
jget "$WORK/pack-alpha.json" 'JSON.stringify({name:j.name,"dist-tags":j["dist-tags"],tarball:j.versions["1.2.0"].dist.tarball},null,2)'
ALPHA_URL="$(jget "$WORK/pack-alpha.json" 'j.versions["1.2.0"].dist.tarball')"
ALPHA_SHA="$(jget "$WORK/index.json" 'j.installable.find(x=>x.name==="alpha-core").sha256')"
ALPHA_LINK_CODE="$(curl_get "$ALPHA_URL" "$WORK/alpha-core.tgz")"
ALPHA_DISK_SHA="$(sha256sum "$ROOT/data/repo-a/alpha-core-1.2.0.tgz" | cut -d' ' -f1)"
ALPHA_DL_SHA="$(sha256sum "$WORK/alpha-core.tgz" | cut -d' ' -f1)"
echo "alpha link HTTP=$ALPHA_LINK_CODE downloaded sha=$ALPHA_DL_SHA"
[[ "$ALPHA_LINK_CODE" == "200" && "$ALPHA_DL_SHA" == "$ALPHA_SHA" && "$ALPHA_DL_SHA" == "$ALPHA_DISK_SHA" ]] \
  && pass "pinned alpha-core tarball delivers bytes matching the bound digest" \
  || bad "alpha tarball digest mismatch (http=$ALPHA_LINK_CODE)"

curl -s "${CURL_TLS[@]}" "$REG_URL/conflict-pkg" -o "$WORK/pack-conflict.json"
echo "--- GET /registry/conflict-pkg (versions only 2.0.0; x-conflicts shown) ---"
jget "$WORK/pack-conflict.json" 'JSON.stringify({versions:Object.keys(j.versions),"dist-tags":j["dist-tags"],"x-conflicts":j["x-conflicts"]},null,2)'
CV_CODE="$(curl_get "$REG_URL/conflict-pkg/1.0.0" "$WORK/conflict-version.json")"
echo "GET /registry/conflict-pkg/1.0.0 -> HTTP $CV_CODE"
[[ "$CV_CODE" == "404" ]] && pass "conflicted exact version is 404 with conflict payload" || bad "conflicted version status=$CV_CODE"
if jassert "$WORK/conflict-version.json" 'j.code==="CONFLICTED_VERSION_NOT_INSTALLABLE" && Array.isArray(j.conflict?.entries) && j.conflict.entries.length===2'; then
  pass "404 body carries conflict repos/digests"
else
  bad "conflict version body missing conflict detail"; cat "$WORK/conflict-version.json"
fi

# ===========================================================================
section "场景 3/4：正常 npm 安装（构建机只配 $REG_URL/ 一个地址，覆盖两库）"
# ===========================================================================
echo "[registry-demo] writing a consumer project with .npmrc registry=$REG_URL/"
npm_project "$WORK/npm-normal" \
  alpha-core@1.2.0 beta-pkg@2.3.1 lib-vector@0.9.0 common-utils@1.0.0 conflict-pkg@2.0.0
NPM_NORMAL_RC=$?
echo "npm install (5 packages) rc=$NPM_NORMAL_RC; log: $WORK/npm-normal/npm-install.log"
[[ "$NPM_NORMAL_RC" -eq 0 ]] && pass "npm install of packages from repo-a + repo-b + merged entry succeeded" \
  || { bad "normal npm install failed"; tail -20 "$WORK/npm-normal/npm-install.log"; }
if [[ "$NPM_NORMAL_RC" -eq 0 ]]; then
  printf '%s\n' \
    'alpha-core|index.js|ALPHA_CORE_VERSION = "1.2.0"' \
    'beta-pkg|lib.js|BETA_PKG_VERSION = "2.3.1"' \
    'lib-vector|vector.js|VECTOR_VERSION = "0.9.0"' \
    'common-utils|index.js|COMMON-UTILS-SHARED-MARKER-9e21-merged' \
    'conflict-pkg|index.js|CONFLICT-PKG-2.0.0-OK-MARKER-installable' \
    | verify_markers "$WORK/npm-normal" || FAIL=1
fi
grep -q '/registry/tarball/' "$WORK/npm-normal/package-lock.json" 2>/dev/null \
  && pass "package-lock.json pins /registry/tarball/ links" || bad "package-lock missing registry tarball links"

echo; echo "--- 同版冲突版本的 npm 安装必须失败 ---"
npm_project "$WORK/npm-conflict" conflict-pkg@1.0.0
NPM_CONFLICT_RC=$?
echo "npm install conflict-pkg@1.0.0 rc=$NPM_CONFLICT_RC"
if [[ "$NPM_CONFLICT_RC" -ne 0 ]] && grep -Eqi 'No matching version|ETARGET|notarget|404' "$WORK/npm-conflict/npm-install.log"; then
  pass "npm refuses conflict-pkg@1.0.0 (no installable version)"
  grep -E 'npm error (code|notarget)' "$WORK/npm-conflict/npm-install.log" | head -4 | sed 's/^/    /'
else
  bad "conflict version npm install unexpectedly succeeded or failed for the wrong reason"
  tail -20 "$WORK/npm-conflict/npm-install.log"
fi

# ===========================================================================
section "场景 4/4（核心）：源站换包后，旧摘要链接只交付原摘要包，否则明确报错"
# ===========================================================================
echo "[registry-demo] resetting fixtures to the deterministic D1 baseline ..."
node "$ROOT/scripts/gen-fixtures.mjs" > "$WORK/fixtures-reset.log" 2>&1 \
  && pass "fixtures regenerated (rotate-pkg@1.0.0 = original D1)" || bad "fixture reset failed"
curl -s "${CURL_TLS[@]}" -X POST "$REG_URL/admin/reindex" -o /dev/null
curl_get "$REG_URL/index" "$WORK/index-rotate.json" >/dev/null
OLD_URL="$(jget "$WORK/index-rotate.json" 'j.installable.find(x=>x.name==="rotate-pkg"&&x.version==="1.0.0").tarball')"
OLD_SHA="$(jget "$WORK/index-rotate.json" 'j.installable.find(x=>x.name==="rotate-pkg"&&x.version==="1.0.0").sha256')"
echo "OLD pinned link (D1): $OLD_URL"
OLD_CODE="$(curl_get "$OLD_URL" "$WORK/rotate-old-before.tgz")"
OLD_GOT_SHA="$(sha256sum "$WORK/rotate-old-before.tgz" | cut -d' ' -f1)"
OLD_MARKER_OK=0; tar -xzOf "$WORK/rotate-old-before.tgz" 'rotate-pkg-1.0.0/index.js' 2>/dev/null | grep -Fq 'ROTATE-PKG-V1-ORIGINAL-MARKER-D1' && OLD_MARKER_OK=1
[[ "$OLD_CODE" == "200" && "$OLD_GOT_SHA" == "$OLD_SHA" && "$OLD_MARKER_OK" == "1" ]] \
  && pass "before swap: old link delivers the ORIGINAL D1 package (marker V1)" \
  || bad "pre-swap old link check failed (http=$OLD_CODE sha=$OLD_GOT_SHA want=$OLD_SHA marker=$OLD_MARKER_OK)"

echo; echo "[registry-demo] replacing the source artifact in repo-a (scripts/replace-package.mjs) ..."
node "$ROOT/scripts/replace-package.mjs" --repo a --name rotate-pkg --version 1.0.0 --json > "$WORK/replace.json"
cat "$WORK/replace.json"; echo
NEW_SHA="$(jget "$WORK/replace.json" 'j.newSha256')"
OLD_FROM_HELPER="$(jget "$WORK/replace.json" 'j.oldSha256')"
[[ -n "$NEW_SHA" && "$NEW_SHA" != "$OLD_SHA" && "$OLD_FROM_HELPER" == "$OLD_SHA" ]] \
  && pass "source now serves a different digest D2=$NEW_SHA (helper agrees with index D1)" \
  || bad "replacement digest transition inconsistent (NEW=$NEW_SHA OLD_IDX=$OLD_SHA OLD_HELPER=$OLD_FROM_HELPER)"

curl -s "${CURL_TLS[@]}" -X POST "$REG_URL/admin/reindex" -o /dev/null
curl_get "$REG_URL/index" "$WORK/index-after.json" >/dev/null
NEW_URL="$(jget "$WORK/index-after.json" 'j.installable.find(x=>x.name==="rotate-pkg"&&x.version==="1.0.0").tarball')"
NEW_IDX_SHA="$(jget "$WORK/index-after.json" 'j.installable.find(x=>x.name==="rotate-pkg"&&x.version==="1.0.0").sha256')"
echo "NEW pinned link (D2): $NEW_URL"
[[ "$NEW_IDX_SHA" == "$NEW_SHA" && "$NEW_URL" != "$OLD_URL" ]] && pass "fresh index advertises the new D2 link" || bad "new index link/digest mismatch"

echo; echo "--- NOW request the OLD D1 link after the source swap ---"
OLD_AFTER_CODE="$(curl_get "$OLD_URL" "$WORK/old-link-after.json")"
echo "OLD link after swap -> HTTP $OLD_AFTER_CODE ; body:"
jget "$WORK/old-link-after.json" 'JSON.stringify(j,null,2)'
[[ "$OLD_AFTER_CODE" == "409" ]] && pass "old link rejected with HTTP 409 (explicit error, no new bytes delivered)" \
  || bad "old link after swap returned HTTP $OLD_AFTER_CODE (expected 409)"
if jassert "$WORK/old-link-after.json" "j.code===\"PINNED_DIGEST_MISMATCH\" && j.pinnedSha256===\"$OLD_SHA\" && j.actualSha256===\"$NEW_SHA\" && j.repo===\"a\""; then
  pass "error body binds pinned D1 vs actual D2 and explains the swap"
else
  bad "old-link error payload does not name pinned/actual digests"
fi

echo; echo "--- the NEW D2 link still downloads and installs the replacement ---"
NEW_CODE="$(curl_get "$NEW_URL" "$WORK/rotate-new-after.tgz")"
NEW_GOT_SHA="$(sha256sum "$WORK/rotate-new-after.tgz" | cut -d' ' -f1)"
NEW_MARKER_OK=0; tar -xzOf "$WORK/rotate-new-after.tgz" 'rotate-pkg-1.0.0/index.js' 2>/dev/null | grep -Fq 'ROTATE_PKG-1.0.0-V2-REPLACED-MARKER-NEW-DIGEST' && NEW_MARKER_OK=1
[[ "$NEW_CODE" == "200" && "$NEW_GOT_SHA" == "$NEW_SHA" && "$NEW_MARKER_OK" == "1" ]] \
  && pass "new D2 link delivers the replacement package (marker V2)" \
  || bad "new link delivery failed (http=$NEW_CODE sha=$NEW_GOT_SHA/$NEW_SHA marker=$NEW_MARKER_OK)"
npm_project "$WORK/npm-rotate" rotate-pkg@1.0.0
ROTATE_NPM_RC=$?
[[ "$ROTATE_NPM_RC" -eq 0 ]] && pass "npm install rotate-pkg@1.0.0 via the new index succeeds" \
  || { bad "rotate npm install failed"; tail -20 "$WORK/npm-rotate/npm-install.log"; }
if [[ "$ROTATE_NPM_RC" -eq 0 ]]; then
  if grep -Fq 'ROTATE_PKG-1.0.0-V2-REPLACED-MARKER-NEW-DIGEST' "$WORK/npm-rotate/node_modules/rotate-pkg/index.js"; then
    pass "installed rotate-pkg is the NEW (post-swap) content"
  else
    bad "installed rotate-pkg does not contain the V2 replacement marker"
  fi
fi

echo; echo "[registry-demo] restoring deterministic fixtures and verifying the OLD link is served again ..."
node "$ROOT/scripts/gen-fixtures.mjs" > "$WORK/fixtures-restore.log" 2>&1
restore_manifest_fault
curl -s "${CURL_TLS[@]}" -X POST "$REG_URL/admin/reindex" -o /dev/null
OLD_RESTORED_CODE="$(curl_get "$OLD_URL" "$WORK/rotate-old-restored.tgz")"
OLD_RESTORED_SHA="$(sha256sum "$WORK/rotate-old-restored.tgz" | cut -d' ' -f1)"
[[ "$OLD_RESTORED_CODE" == "200" && "$OLD_RESTORED_SHA" == "$OLD_SHA" ]] \
  && pass "after restore, the original D1 old link works byte-identically again" \
  || bad "post-restore old link failed (http=$OLD_RESTORED_CODE sha=$OLD_RESTORED_SHA)"

# ===========================================================================
section "场景 5/4：任一 manifest 无法读取或解析 -> 索引报源站不可用 (503)"
# ===========================================================================
if [[ "${SKIP_MANIFEST_FAULT:-0}" == "1" ]]; then
  echo "  (SKIP_MANIFEST_FAULT=1 — skipping on-disk manifest fault phase)"
else
  if [[ ! -f "$MANIFEST_B" ]]; then
    echo "  (manifest $MANIFEST_B not present on this host; skipping fs fault phase)"
  else
    cp "$MANIFEST_B" "$MANIFEST_B_BAK"
    printf '{ "packages": [ { "name": "broken", "file": "x.tgz", "sha256": "nope" ' > "$MANIFEST_B"
    curl -s "${CURL_TLS[@]}" -X POST "$REG_URL/admin/reindex" -o "$WORK/reindex-bad-json.json" || true
    FB_CODE="$(curl_get "$REG_URL/index" "$WORK/manifest-bad-json.json")"
    echo "corrupt JSON manifest -> GET /registry/index HTTP $FB_CODE"
    [[ "$FB_CODE" == "503" ]] && pass "unparseable manifest -> 503" || bad "parse-fault status=$FB_CODE"
    if jassert "$WORK/manifest-bad-json.json" 'j.error==="source_unavailable" && j.reason==="manifest_parse_failed" && j.details?.repo==="b"'; then
      pass "503 body says source_unavailable / manifest_parse_failed / repo b"
    else
      bad "parse-fault body wrong"; cat "$WORK/manifest-bad-json.json"
    fi

    cp "$MANIFEST_B_BAK" "$MANIFEST_B"
    mv "$MANIFEST_B" "$WORK/manifest-b.hidden"
    curl -s "${CURL_TLS[@]}" -X POST "$REG_URL/admin/reindex" -o "$WORK/reindex-missing.json" || true
    FM_CODE="$(curl_get "$REG_URL/index" "$WORK/manifest-missing.json")"
    echo "missing manifest -> GET /registry/index HTTP $FM_CODE"
    [[ "$FM_CODE" == "503" ]] && pass "unreadable (missing) manifest -> 503" || bad "missing-manifest status=$FM_CODE"
    if jassert "$WORK/manifest-missing.json" 'j.error==="source_unavailable" && j.reason==="manifest_read_failed" && j.details?.repo==="b"'; then
      pass "503 body says source_unavailable / manifest_read_failed / repo b"
    else
      bad "read-fault body wrong"; cat "$WORK/manifest-missing.json"
    fi

    mv "$WORK/manifest-b.hidden" "$MANIFEST_B"
    cp "$MANIFEST_B_BAK" "$MANIFEST_B"
    curl -s "${CURL_TLS[@]}" -X POST "$REG_URL/admin/reindex" -o /dev/null
    FR_CODE="$(curl_get "$REG_URL/index" "$WORK/index-final.json")"
    [[ "$FR_CODE" == "200" ]] && pass "manifest restored -> index 200" || bad "restore index status=$FR_CODE"
  fi
fi
restore_manifest_fault

# ===========================================================================
echo
echo "########################################################################"
if [[ "$FAIL" -eq 0 ]]; then
  echo "# REGISTRY DEMO OK: 正常安装 / 同版冲突 / 换包旧链接 / 清单故障 全部核对通过"
else
  echo "# REGISTRY DEMO FAILED: 见上方 FAIL 行（产物在 $WORK）"
fi
cat <<EOF
#
# 手动复现（构建机只配一个地址）：
#   npm config set registry ${REG_URL}/
#   npm config set cafile ${CA_FILE:-/path/to/ca.pem}   # 私有 CA；演示可用 strict-ssl=false
#   npm install alpha-core@1.2.0 common-utils@1.0.0 conflict-pkg@2.0.0
#   npm install conflict-pkg@1.0.0        # 预期失败：该版摘要冲突已下架
#
# API 请求：
#   curl --cacert ${CA_FILE:-certs/ca.pem} -s ${REG_URL}/index | jq .
#   curl --cacert ${CA_FILE:-certs/ca.pem} -s ${REG_URL}/alpha-core | jq .
#   curl --cacert ${CA_FILE:-certs/ca.pem} -s -o pkg.tgz "<索引中的 tarball 链接>"
#
# 证据产物：$WORK/*.json 与各 npm-*/npm-install.log
# 服务端日志：docker compose logs proxy origin  （本地：test-output/registry-local/*.log）
########################################################################
EOF
exit "$FAIL"
