#!/bin/sh
# Run the conformance suite on Linux under Wine against a Windows worker build: the Windows node.exe runs the test
# runner, the mock OpenAI server and the Node worker; the native worker is <out>/native/pi-native.exe (cross-built with
# SCRIPTC_TARGET=x86_64-windows-gnu and the scriptc-intl-windows overlay, see docs/scriptc-findings.md, section 7).
# A development check, not a substitute for Windows: Wine differs from Windows in places (see the same section).
#
#   WINDOWS_NODE=/path/to/node-v24-win-x64/node.exe scripts/wine/conformance.sh <out> [scenario,scenario]
#
# WINE (default wine64), WINEPREFIX and WINEDEBUG (default -all) are passed through.
set -eu
out=${1:?usage: scripts/wine/conformance.sh <out dir> [scenarios]}
scenarios=${2:-}
: "${WINDOWS_NODE:?set WINDOWS_NODE to a Windows node.exe}"
WINE=${WINE:-wine64}
export WINEDEBUG=${WINEDEBUG:--all}
root=$(cd "$(dirname "$0")/../.." && pwd)
out=$(cd "$out" && pwd)
test -f "$out/native/pi-native.exe" || { echo "no $out/native/pi-native.exe" >&2; exit 1; }
# Wine 9 aborts at start ("free(): invalid pointer") when the user's runtime directory is missing.
runtime_dir=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}
if [ ! -d "$runtime_dir" ]; then mkdir -p "$runtime_dir" && chmod 700 "$runtime_dir"; fi
winpath() { echo "Z:$1" | tr / '\\'; }
# node.exe's directory on Wine's PATH, so the harness can start the Node worker by name. A WINEPATH already set is
# kept after it: that is where rg.exe and fd.exe go (Pi's grep and find tools; the bash tool finds Git for Windows at
# C:\Program Files\Git in the prefix).
WINEPATH=$(winpath "$(dirname "$WINDOWS_NODE")")${WINEPATH:+;$WINEPATH}
export WINEPATH
# Wine fails a TCP connect when keep-alive is set before the socket connects, which undici's fetch does.
NODE_OPTIONS="--import=file:///Z:$root/scripts/wine/keepalive-after-connect.mjs"
export NODE_OPTIONS
export PI_SCRIPTC_OUT="$(winpath "$out")" PI_SCRIPTC_REQUIRE_NATIVE=1
if [ -n "$scenarios" ]; then export PI_SCRIPTC_SCENARIOS="$scenarios"; fi
cd "$root"
# Windows Node under Wine fails with EBADF when its stdout is a pipe; write the report to a file instead.
log="$out/conformance-wine.txt"
status=0
"$WINE" "$WINDOWS_NODE" --test --test-reporter=spec test/conformance.test.mjs > "$log" 2>&1 || status=$?
cat "$log"
exit "$status"
