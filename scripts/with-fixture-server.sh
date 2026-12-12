#!/usr/bin/env bash
# Runs a command with a fresh local OpenAI-compatible fixture server; {BASE_URL} in the arguments is replaced.
#   scripts/with-fixture-server.sh <script.json> <command...>
set -uo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
script="$1"; shift
fifo="$(mktemp -u)"; mkfifo "$fifo"
node "$root/test/fixtures/openai-server.mjs" --script "$script" > "$fifo" &
pid=$!
read -r line < "$fifo"; rm -f "$fifo"
port="$(echo "$line" | sed -E 's/.*"port":([0-9]+).*/\1/')"
args=()
for a in "$@"; do args+=("${a//\{BASE_URL\}/http://127.0.0.1:$port/v1}"); done
"${args[@]}"; status=$?
kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null
exit $status
