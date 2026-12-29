#!/usr/bin/env bash
# Linux only. Expose the native distribution, Python and system libraries to the benchmark.
# Neither the Node toolchain nor the JS extension host is mounted. Keep setup outside timings.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
out=${PI_SCRIPTC_OUT:-"$root/out"}
if ! command -v bwrap >/dev/null || ! /usr/bin/python3 -I -S -B -c 'import sys; sys.exit(sys.version_info < (3, 11))'; then
	echo "Requires bubblewrap (bwrap) and /usr/bin/python3 >= 3.11 on Linux." >&2
	exit 1
fi
assets=()
mount_worker() {
	local native="$1/native" target="/$2" file
	if [[ ! -x "$native/pi-native" || ! -d "$native/pi-package" ]]; then
		echo "Missing $native/pi-native or pi-package. Build with node scripts/build-worker.mjs --native-only first." >&2
		exit 1
	fi
	assets+=(--ro-bind "$native/pi-native" "$target/pi-native" --ro-bind "$native/pi-package" "$target/pi-package")
	for file in "$native"/icudt*.dat; do
		if [[ -f "$file" ]]; then assets+=(--ro-bind "$file" "$target/${file##*/}"); fi
	done
}
if [[ ${1:-} == --compare-builds ]]; then
	if (( $# < 4 )); then
		echo "Expected --compare-builds BEFORE REGULAR PGO followed by optional benchmark flags." >&2
		exit 2
	fi
	mount_worker "$2" before
	mount_worker "$3" regular
	mount_worker "$4" pgo
	shift 4
	set -- --compare-builds "$@"
else
	mount_worker "$out" native
	if [[ ${1:-} == --plugin ]]; then
		if [[ ! -f "${2:-}/pi-plugin.json" ]]; then
			echo "Expected --plugin DIR with a directory from plugin build, followed by optional benchmark flags." >&2
			exit 2
		fi
		assets+=(--ro-bind "$2" /plugin --ro-bind "$root/bench/plugin-pgo/memory.py" /bench/memory.py)
		shift 2
		set -- --plugin "$@"
	fi
fi
report="$out/benchmark-no-node"
mkdir -p "$report"
exec bwrap --die-with-parent --unshare-user --unshare-pid --unshare-net --clearenv \
	--setenv PATH /empty --dir /empty --setenv LANG C.UTF-8 --setenv HOME /tmp \
	--dev /dev --proc /proc --tmpfs /tmp \
	--ro-bind /usr/lib /usr/lib --ro-bind /lib /lib --ro-bind-try /lib64 /lib64 \
	--ro-bind /usr/bin/python3 /usr/bin/python3 "${assets[@]}" \
	--ro-bind "$root/test/fixtures/worker-scenarios.json" /bench/worker-scenarios.json \
	--ro-bind "$root/scripts/benchmark-no-node.py" /bench/benchmark.py \
	--bind "$report" /report --chdir /tmp \
	/usr/bin/python3 -I -S -B /bench/benchmark.py "$@"
