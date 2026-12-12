#!/usr/bin/env bash
# Build one entry twice from the same staged sources (Node bundle via esbuild, native via scriptc), run both with
# the same arguments and diff their stdout. Usage: scripts/compare.sh <entry.ts> [args...]
set -uo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
export PATH="$root/toolchain/node_modules/.bin:$PATH"
entry="$1"; shift
name="$(basename "$entry" .ts)"
mkdir -p out/node out/native out/traces
upstream/pi/node_modules/.bin/esbuild "$entry" --bundle --platform=node --format=esm --tsconfig=tsconfig.json \
  --outfile="out/node/$name.mjs" --log-level=warning \
  --banner:js="import { createRequire as __piCreateRequire } from 'node:module'; const require = __piCreateRequire(import.meta.url);" || exit 2
if [ "${SKIP_NATIVE_BUILD:-0}" != 1 ]; then
  scriptc build "$entry" --define='process.env.PI_SCRIPTC_NATIVE="1"' -o "out/native/$name" > "out/native/$name.build.txt" 2>&1 || { echo "native build failed:"; grep -E "error|SC[0-9]{4}" "out/native/$name.build.txt" | head -30; exit 3; }
fi
node "out/node/$name.mjs" "$@" > "out/traces/$name.node.jsonl" 2> "out/traces/$name.node.err"; ne=$?
"./out/native/$name" "$@" > "out/traces/$name.native.jsonl" 2> "out/traces/$name.native.err"; xe=$?
echo "exit: node=$ne native=$xe"
if [ $ne = $xe ] && diff -q "out/traces/$name.node.jsonl" "out/traces/$name.native.jsonl" > /dev/null; then
  echo "IDENTICAL ($(wc -l < "out/traces/$name.node.jsonl") lines)"; exit 0
fi
diff "out/traces/$name.node.jsonl" "out/traces/$name.native.jsonl" | cut -c1-300 | head -40
exit 1
