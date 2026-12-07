#!/usr/bin/env bash
# Local end-to-end harness for the shared npm registry (no Docker needed).
#
# Runs the exact same src/origin.js + src/proxy.js code used by the Compose
# image, regenerates the registry fixtures (merge / conflict / rotate /
# oversize), maps both repo domains to 127.0.0.1 via the PROXY_HOST_MAP seam,
# then runs:
#   1. scripts/registry-selftest.mjs  (67 assertions incl. real npm installs
#      and on-disk manifest fault injection)
#   2. scripts/registry-demo.sh      (curl + npm showcase with built-in checks:
#      normal install / same-version conflict / old link after source swap /
#      manifest-unavailable 503)
#
# Logs and captured output land in test-output/registry-local/. Teardown is
# automatic. For the Docker path use:
#   docker compose up -d --build && ./scripts/registry-demo.sh
#   docker compose run --rm registry-tester
set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="$ROOT/test-output/registry-local"
mkdir -p "$OUT"
cd "$ROOT"

echo "[registry-local] root=$ROOT"
if [[ ! -f "$ROOT/certs/ca.pem" || ! -f "$ROOT/certs/server.crt" ]]; then
  echo "[registry-local] generating TLS certs"
  bash "$ROOT/scripts/gen-certs.sh" > "$OUT/certs.log" 2>&1
fi
node "$ROOT/scripts/gen-fixtures.mjs" > "$OUT/fixtures.log" 2>&1
echo "[registry-local] fixtures ready (see $OUT/fixtures.log)"

ORIGIN_PORT="${ORIGIN_PORT:-8443}"
PROXY_PORT="${PROXY_PORT:-8080}"

# Best-effort cleanup of stale listeners from a previous aborted run.
for port in "$ORIGIN_PORT" "$PROXY_PORT"; do
  if command -v fuser >/dev/null 2>&1; then fuser -k "${port}/tcp" 2>/dev/null || true; fi
done
sleep 0.5

echo "[registry-local] starting origin on 127.0.0.1:$ORIGIN_PORT"
CERT_DIR="$ROOT/certs" \
ORIGIN_HOST=127.0.0.1 ORIGIN_PORT="$ORIGIN_PORT" \
ORIGIN_MAX_CONCURRENT_STREAMS=2 ORIGIN_DELAY_MS="${REGISTRY_ORIGIN_DELAY_MS:-0}" \
  node "$ROOT/src/origin.js" > "$OUT/origin.log" 2>&1 &
ORIGIN_PID=$!

echo "[registry-local] starting proxy+registry on 127.0.0.1:$PROXY_PORT (host-map DNS seam)"
CERT_DIR="$ROOT/certs" \
PROXY_HOST=127.0.0.1 PROXY_PORT="$PROXY_PORT" \
ORIGIN_PORT="$ORIGIN_PORT" \
REPO_A_DOMAIN=repo-a.internal REPO_B_DOMAIN=repo-b.internal \
PROXY_HOST_MAP='repo-a.internal=127.0.0.1,repo-b.internal=127.0.0.1' \
POOL_MAX_CONNECTIONS=2 POOL_MAX_STREAMS_PER_CONN=1 \
POOL_REQUEST_TIMEOUT_MS=20000 \
  node "$ROOT/src/proxy.js" > "$OUT/proxy.log" 2>&1 &
PROXY_PID=$!

cleanup() {
  echo "[registry-local] tearing down (pids $PROXY_PID $ORIGIN_PID)"
  kill "$PROXY_PID" "$ORIGIN_PID" 2>/dev/null || true
  sleep 0.5
  kill -9 "$PROXY_PID" "$ORIGIN_PID" 2>/dev/null || true
}
trap cleanup EXIT

echo "[registry-local] waiting for proxy healthz"
READY=0
for i in $(seq 1 60); do
  if CA_FILE="$ROOT/certs/ca.pem" HEALTH_URL="https://127.0.0.1:$PROXY_PORT/healthz" \
       node "$ROOT/scripts/healthcheck.mjs" 2>/dev/null; then
    READY=1
    break
  fi
  if ! kill -0 "$PROXY_PID" 2>/dev/null; then
    echo "[registry-local] proxy exited early; tail of $OUT/proxy.log:"
    tail -50 "$OUT/proxy.log"
    exit 1
  fi
  sleep 0.25
done
if [[ "$READY" != "1" ]]; then
  echo "[registry-local] proxy did not become ready; proxy log:"
  tail -80 "$OUT/proxy.log"
  exit 1
fi
echo "[registry-local] stack is healthy"

echo
echo "################################################################"
echo "# RUN 1/2: scripts/registry-selftest.mjs (67 assertions + npm)"
echo "################################################################"
set +e
BASE_URL="https://127.0.0.1:$PROXY_PORT" CA_FILE="$ROOT/certs/ca.pem" \
REGISTRY_FAULT_FS=1 REGISTRY_DATA_ROOT="$ROOT/data" \
  node "$ROOT/scripts/registry-selftest.mjs" 2>&1 | tee "$OUT/registry-selftest.log"
ST_RC="${PIPESTATUS[0]}"

echo
echo "################################################################"
echo "# RUN 2/2: scripts/registry-demo.sh (scenario showcase)"
echo "################################################################"
BASE_URL="https://127.0.0.1:$PROXY_PORT/registry" CA_FILE="$ROOT/certs/ca.pem" \
WORK_DIR="$ROOT/test-output/registry-demo" \
  bash "$ROOT/scripts/registry-demo.sh" 2>&1 | tee "$OUT/registry-demo.log"
DEMO_RC="${PIPESTATUS[0]}"
set -e

echo
echo "[registry-local] selftest rc=$ST_RC, demo rc=$DEMO_RC"
echo "[registry-local] logs: $OUT/registry-selftest.log $OUT/registry-demo.log $OUT/proxy.log $OUT/origin.log"
if [[ "$ST_RC" -ne 0 || "$DEMO_RC" -ne 0 ]]; then
  echo "[registry-local] REGISTRY CHECKS FAILED"
  exit 1
fi
echo "[registry-local] ALL REGISTRY CHECKS PASSED"
exit 0
