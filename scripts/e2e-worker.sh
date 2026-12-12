#!/usr/bin/env bash
# Run one worker build (node|native) against the fixture server with a scripted conversation.
#   scripts/e2e-worker.sh <node|native> <script.json> <workdir> [pi args...]
# Writes <workdir>/<runtime>.jsonl (stdout), .err (stderr) and .requests.json (what the server received).
set -uo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
runtime="$1"; script="$2"; work="$3"; shift 3
mkdir -p "$work/agent" "$work/cwd"
[ -f "$work/cwd/hello.txt" ] || echo "hello from the fixture" > "$work/cwd/hello.txt"
rm -f "$work/server.out"
node "$root/test/fixtures/openai-server.mjs" --script "$script" > "$work/server.out" &
server=$!
trap 'kill $server 2>/dev/null' EXIT
until grep -q '"port"' "$work/server.out" 2>/dev/null; do sleep 0.1; done
port=$(head -1 "$work/server.out" | sed 's/[^0-9]//g')
cat > "$work/agent/models.json" <<JSON
{ "providers": { "fixture": { "baseUrl": "http://127.0.0.1:$port/v1", "api": "openai-completions", "apiKey": "fixture-key",
  "models": [ { "id": "fixture-model", "contextWindow": 32000, "maxTokens": 1024 } ] } } }
JSON
if [ "$runtime" = native ]; then cmd=("$root/out/native/pi-native"); else cmd=(node "$root/out/node/pi-worker.mjs"); fi
(cd "$work/cwd" && PI_CODING_AGENT_DIR="$work/agent" PI_SCRIPTC_EXT_HOST="$root/out/native/pi-ext-host.mjs" \
  PI_OFFLINE=1 timeout "${E2E_TIMEOUT:-60}" "${cmd[@]}" "$@" < /dev/null > "$work/$runtime.jsonl" 2> "$work/$runtime.err")
rc=$?
curl -s "http://127.0.0.1:$port/__requests" > "$work/$runtime.requests.json"
echo "$runtime exit=$rc lines=$(wc -l < "$work/$runtime.jsonl")"
exit $rc
