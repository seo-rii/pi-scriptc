"""Linux x86-64 probe for the plugin benchmarks: memory.py OUTPUT [--hosts N] COMMAND... A worker has at most N hosts (1)."""
import ctypes
import errno
import json
import os
from pathlib import Path
import resource
import subprocess
import sys
import time

# Linux x86-64 syscall number. Fail explicitly on unsupported hosts or restricted kernels.
SYS_KCMP = 312
KCMP_VM = 1
LIBC = ctypes.CDLL(None, use_errno=True)
INTERVAL_MS = 3


def shares_vm(parent, child):
    result = LIBC.syscall(SYS_KCMP, parent, child, KCMP_VM, ctypes.c_ulong(0), ctypes.c_ulong(0))
    if result == -1:
        code = ctypes.get_errno()
        if code == errno.ESRCH:
            raise ProcessLookupError
        raise OSError(code, f"kcmp(KCMP_VM) failed: {os.strerror(code)}")
    return result == 0


def memory(pid):
    base = Path("/proc", str(pid))
    exe = os.readlink(base / "exe")
    fields = {}
    for line in (base / "smaps_rollup").read_text().splitlines():
        if line.startswith(("Rss:", "Pss:", "Pss_Anon:", "Pss_File:")):
            key, value, _ = line.split()
            fields[key[:-1]] = int(value)
    if os.readlink(base / "exe") != exe or len(fields) != 4:
        raise ProcessLookupError
    return exe, fields


def children(pid):
    result = set()
    for thread in Path("/proc", str(pid), "task").iterdir():
        try:
            result.update(map(int, (thread / "children").read_text().split()))
        except (ProcessLookupError, FileNotFoundError):
            pass
    return result


def sample(pid, limit=1):
    exe, worker = memory(pid)
    row = dict(worker, WorkerRss=worker["Rss"], HostRss=0, RawRss=worker["Rss"])
    hosts = []
    duplicate = False
    for child in children(pid):
        shared = shares_vm(pid, child)
        child_exe, values = memory(child)
        if shared != shares_vm(pid, child):
            raise ProcessLookupError
        row["RawRss"] += values["Rss"]
        if shared:
            # An attempted spawn can still share the worker VM while the real host runs.
            duplicate = True
            continue
        if len(hosts) == limit:
            raise ValueError(f"Unexpected extra processes in benchmark: {[path for _, path in hosts]}, {child_exe}")
        if children(child):
            raise ValueError("Unexpected extension-host subprocess")
        hosts.append((child, child_exe))
        for name, value in values.items():
            row[name] += value
        row["HostRss"] += values["Rss"]
    return exe, row, hosts, duplicate


def profile(command, checkpoint, limit=1):
    if sys.platform != "linux" or os.uname().machine != "x86_64":
        raise RuntimeError("Requires Linux x86-64")
    if not shares_vm(os.getpid(), os.getpid()):
        raise RuntimeError("Cannot validate KCMP_VM")
    expected = os.path.realpath(command[0])
    peaks, observed, requests = {}, set(), []
    samples = discarded = shared = before_exec = 0
    with subprocess.Popen(command) as child:
        try:
            while child.poll() is None:
                try:
                    requested = checkpoint.exists()
                    exe, row, hosts, duplicate = sample(child.pid, limit)
                    if exe != expected:
                        # Skip initial launcher mappings until the worker image replaces them.
                        if not samples and exe == os.path.realpath(sys.executable):
                            before_exec += 1
                            time.sleep(INTERVAL_MS / 1000)
                            continue
                        raise ValueError(f"Unexpected worker executable {exe} after {samples} observations")
                    observed.update(hosts)
                    shared += int(duplicate)
                    samples += 1
                    if requested:
                        requests.append(row)
                        checkpoint.unlink()
                    for key, value in row.items():
                        peaks[key] = max(peaks.get(key, 0), value)
                except (FileNotFoundError, ProcessLookupError):
                    # A PID exited or crossed exec during this sample.
                    discarded += 1
                time.sleep(INTERVAL_MS / 1000)
        finally:
            if child.poll() is None:
                child.kill()
    if child.returncode:
        raise SystemExit(child.returncode)
    if not samples or not peaks["Rss"]:
        raise RuntimeError("No usable worker RSS samples")
    usage = resource.getrusage(resource.RUSAGE_CHILDREN)
    return dict(peakKiB=peaks, requestsKiB=requests, hosts=[path for _, path in sorted(observed)],
                observations=samples, excluded=discarded, preExec=before_exec, duplicateVM=shared,
                cpuMs=(usage.ru_utime + usage.ru_stime) * 1000, intervalMs=INTERVAL_MS)


if __name__ == "__main__":
    output_path, *command = sys.argv[1:]
    limit = 1
    if command[0] == "--hosts":
        limit = int(command[1])
        command = command[2:]
    result = profile(command, Path(output_path + ".request"), limit)
    with open(output_path, "x") as output:
        json.dump(result, output)
