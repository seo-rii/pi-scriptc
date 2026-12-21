#!/usr/bin/env bash
# Linux only. Expose the native distribution, Python and system libraries to the benchmark.
# Neither the Node toolchain nor the JS extension host is mounted. Keep setup outside timings.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
out=${PI_SCRIPTC_OUT:-"$root/out"}
native="$out/native"
if ! command -v bwrap >/dev/null || ! /usr/bin/python3 -I -S -B -c 'import sys; sys.exit(sys.version_info < (3, 11))'; then
	echo "Requires bubblewrap (bwrap) and /usr/bin/python3 >= 3.11 on Linux." >&2
	exit 1
fi
if [[ ! -x "$native/pi-native" || ! -d "$native/pi-package" ]]; then
	echo "Missing $native/pi-native or pi-package. Build with node scripts/build-worker.mjs --native-only first." >&2
	exit 1
fi
assets=()
for file in "$native"/icudt*.dat; do
	if [[ -f "$file" ]]; then assets+=(--ro-bind "$file" "/native/${file##*/}"); fi
done
report="$out/benchmark-no-node"
mkdir -p "$report"
exec bwrap --die-with-parent --unshare-user --unshare-pid --unshare-net --clearenv \
	--setenv PATH /empty --dir /empty --setenv LANG C.UTF-8 --setenv HOME /tmp \
	--dev /dev --proc /proc --tmpfs /tmp \
	--ro-bind /usr/lib /usr/lib --ro-bind /lib /lib --ro-bind-try /lib64 /lib64 \
	--ro-bind /usr/bin/python3 /usr/bin/python3 \
	--ro-bind "$native/pi-native" /native/pi-native --ro-bind "$native/pi-package" /native/pi-package "${assets[@]}" \
	--ro-bind "$root/test/fixtures/worker-scenarios.json" /bench/worker-scenarios.json \
	--ro-bind "$root/scripts/benchmark-no-node.py" /bench/benchmark.py \
	--bind "$report" /report --chdir /tmp \
	/usr/bin/python3 -I -S -B /bench/benchmark.py "$@"
