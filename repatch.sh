#!/usr/bin/env bash
# Re-applies the tiz0wn → Vetro bridge after a Vetro update.
#
# Usage: ./repatch.sh <TV_IP> [FALLBACK_JS_URL]
#
# The script assumes:
#   - Vetro is running on the TV (port 8099 answering)
#   - The tiz0wn agent is running (boot persistence intact)
#   - The tiz0wn agent already has 0666 output permissions
#   - vetro_fallback.js is served over HTTP (or use the bundled one)
#
# What it does:
#   1. Checks Vetro is reachable
#   2. Finds the agentExecute/status line numbers in the current platform.js
#   3. Backs up the current platform.js (if not already backed up)
#   4. Transfers vetro_fallback.js to the TV
#   5. Splices the fallback into platform.js (head + fallback + tail)
#   6. Restarts the Vetro service
#   7. Verifies agent.connected = true
set -euo pipefail
cd "$(dirname "$0")"

TV=${1:-}
[ -n "$TV" ] || { echo "usage: $0 <TV_IP> [FALLBACK_JS_URL]"; exit 2; }
VETRO="http://$TV:8099"
FALLBACK_URL=${2:-}

exec_tv() {
    local out
    out=$(curl -fsS -m 60 -X POST "$VETRO/exec" \
      -H 'Content-Type: application/json' \
      -d "{\"cmd\":$(python3 -c "import json,sys; print(json.dumps(sys.argv[1]))" "$1")}") || { echo "exec failed: $1" >&2; return 1; }
    python3 -c "import json,sys; d=json.loads(sys.argv[1]); print(d.get('output',''))" "$out"
}

echo "--- checking Vetro on $TV"
curl -fsS -m 10 "$VETRO/status" >/dev/null || { echo "Vetro not answering on $VETRO"; exit 1; }

echo "--- checking tiz0wn agent"
READY=$(exec_tv '[ -f /opt/usr/share/tvroot/enable ] && [ -f /opt/usr/share/tvroot/agent.pid ] && echo YES || echo NO')
[ "$READY" = "YES" ] || { echo "tiz0wn agent not running"; exit 1; }

echo "--- checking if already patched"
HAS_PATCH=$(exec_tv 'grep -c tiz0wnReady /opt/usr/apps/vetrotvapp/res/wgt/service/platform.js 2>/dev/null || echo 0')
if [ "$HAS_PATCH" != "0" ]; then
    echo "already patched — verifying"
    AGENT=$(curl -fsS -m 10 "$VETRO/status" | python3 -c "import json,sys; print(json.load(sys.stdin).get('agent',{}).get('connected'))")
    echo "agent.connected: $AGENT"
    exit 0
fi

echo "--- locating agentExecute and status in platform.js"
LINES=$(exec_tv '
P=/opt/usr/apps/vetrotvapp/res/wgt/service/platform.js
A=$(grep -n "^function agentExecute" "$P" | head -1 | cut -d: -f1)
S=$(grep -n "^function status()" "$P" | head -1 | cut -d: -f1)
T=$(wc -l < "$P")
echo "$A $S $T"
')
read -r ALINE SLINE TOTAL <<< "$LINES"
echo "agentExecute=$ALINE status=$SLINE total=$TOTAL"
[ -n "$ALINE" ] && [ -n "$SLINE" ] || { echo "could not find functions"; exit 1; }

# status() is 5 lines (function + return + }), so skip up to SLINE+4
SKIP=$((SLINE + 4))

echo "--- backing up platform.js"
exec_tv '
B=/opt/usr/share/tvroot/platform.js.orig
P=/opt/usr/apps/vetrotvapp/res/wgt/service/platform.js
[ -f "$B" ] && echo "BACKUP_EXISTS" || { cp "$P" "$B" && echo "BACKUP_OK"; }
'

echo "--- transferring vetro_fallback.js"
if [ -n "$FALLBACK_URL" ]; then
    exec_tv "curl -fsS '$FALLBACK_URL' -o /tmp/vfb.js && wc -c /tmp/vfb.js"
else
    # Serve from this directory temporarily
    PORT=19876
    python3 -m http.server $PORT --bind 0.0.0.0 &>/dev/null &
    HTTP_PID=$!
    trap 'kill $HTTP_PID 2>/dev/null' EXIT
    sleep 1
    HOST_IP=$(ip route get "$TV" | grep -oP 'src \K[0-9.]+' | head -1)
    exec_tv "curl -fsS http://$HOST_IP:$PORT/vetro_fallback.js -o /tmp/vfb.js && wc -c /tmp/vfb.js"
fi

echo "--- applying patch"
exec_tv "
P=/opt/usr/apps/vetrotvapp/res/wgt/service/platform.js
B=/opt/usr/share/tvroot/platform.js.orig
{ head -n $((ALINE - 1)) \"\$B\"; cat /tmp/vfb.js; tail -n +$SKIP \"\$B\"; } > /tmp/pp.js
grep -q fileAgentExec /tmp/pp.js && grep -q module.exports /tmp/pp.js && cp /tmp/pp.js \"\$P\" && echo PATCH_OK || echo PATCH_FAIL
"

echo "--- restarting Vetro service"
VPID=$(exec_tv 'ps -eo pid,args 2>/dev/null | grep vetrotvapp.svc | grep -v grep | awk "{print \$1}"')
if [ -n "$VPID" ]; then
    exec_tv "kill $VPID" || true
    sleep 5
fi

echo "--- verifying"
sleep 3
for i in 1 2 3 4 5; do
    AGENT=$(curl -fsS -m 10 "$VETRO/status" 2>/dev/null | python3 -c "import json,sys; d=json.load(sys.stdin); print(d.get('agent',{}).get('connected'))" 2>/dev/null) && break
    sleep 3
done
echo "agent.connected: ${AGENT:-unknown}"

if [ "${AGENT:-}" = "True" ]; then
    echo "--- bridge active"
    # Quick smoke test
    exec_tv 'id'
    echo "done."
else
    echo "--- WARNING: agent not connected. Check TV manually."
    exit 1
fi
