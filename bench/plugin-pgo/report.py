"""Audit a completed pi-scriptc plugin PGO report and print Markdown tables."""
import json
import math
from pathlib import Path
from random import Random
from statistics import median
import sys

REQUESTS = {"hook": 1, "tool": 2, "first-use": 2, "two-plugins": 3, "rpc": 12}
MODES = ["dynamic", "static", "separate"]


def turns(name, run):
    return run["rpcMs"][1:] if name == "rpc" else [run["wallMs"]]


def validate(report):
    """Reject incomplete or accidentally unbalanced measurements."""
    if not __debug__:
        raise RuntimeError("Report verification requires Python assertions")
    assert report["schema"] == "pi-scriptc/benchmark-plugin-pgo@1"
    assert report["end"] >= report["start"] and report["warmup"] > 0
    files = report["artifacts"]["files"]
    assert (files["before"]["sha256"] == files["after"]["sha256"]) == report["selfCheck"]
    names = [row["name"] for row in report["scenarios"]]
    assert names and len(set(names)) == len(names)
    for row in report["scenarios"]:
        name = row["name"]
        sample = row["samples"]
        labels = ["stock"] + (["stock-none"] if name == "hook" else [])
        modes = MODES + (["native-none"] if name == "hook" else [])
        labels.extend(build + "-" + mode for mode in modes for build in ("before", "after"))
        assert set(labels) == set(sample)
        for phase, count in [("time", report["runs"]), ("memory", report["memory"])]:
            assert count > 0 and count % 2 == 0 and len(row["order"][phase]) == count
            for i, sequence in enumerate(row["order"][phase]):
                offset = i // 2 % len(labels)
                expected = labels[offset:] + labels[:offset]
                assert sequence == (expected[::-1] if i % 2 else expected)
            assert all(len(value[phase]) == count for value in sample.values())
        for label, value in sample.items():
            host = label.endswith(("-dynamic", "-separate"))
            for run in value["time"]:
                assert len(run["rpcMs"]) == (6 if name == "rpc" else 0)
                assert all(math.isfinite(ms) and ms > 0 for ms in [run["wallMs"], *run["rpcMs"]])
            for run in value["memory"]:
                peak = run["peakKiB"]
                assert peak["RawRss"] >= peak["Rss"] >= peak["Pss"] > 0
                assert (peak["HostRss"] > 0) == host
                assert run["observations"] >= len(run["requestsKiB"]) == REQUESTS[name]
                assert 0 <= run["duplicateVM"] <= run["observations"]
                for point in run["requestsKiB"]:
                    assert point["Rss"] == point["WorkerRss"] + point["HostRss"]
                    assert (point["HostRss"] > 0) == host
                    assert all(peak[k] >= v >= 0 for k, v in point.items())


def interval(name, before, after, iterations=5000):
    """Resample pairs of adjacent forward/reverse rounds with all modes and RPC turns together."""
    rng = Random(112)
    first, second = [[turns(name, r) for r in sample["time"]] for sample in (before, after)]
    blocks = len(first) // 2
    changes = []
    for _ in range(iterations):
        starts = [2 * rng.randrange(blocks) for _ in range(blocks)]
        a, b = [median(t for i in starts for k in (i, i + 1) for t in data[k]) for data in (first, second)]
        changes.append(100 * (b / a - 1))
    changes.sort()
    return changes[math.ceil(iterations * 0.025) - 1], changes[math.ceil(iterations * 0.975) - 1]


def summarize(report):
    validate(report)
    if report["selfCheck"]:
        print("Calibration with identical workers. Timing differences reflect measurement noise.\n")
    print("| Case | Mode | Median ms | p95 ms | Peak RSS MiB | Peak PSS MiB |")
    print("| --- | --- | ---: | ---: | ---: | ---: |")
    paired = []
    for row in report["scenarios"]:
        name = row["name"]
        metrics = {}
        for label, value in row["samples"].items():
            times = sorted(t for r in value["time"] for t in turns(name, r))
            elapsed, p95 = median(times), times[math.ceil(len(times) * 0.95) - 1]
            rss, pss = [median(r["peakKiB"][k] for r in value["memory"]) / 1024 for k in ("Rss", "Pss")]
            metrics[label] = elapsed, rss, pss
            print(f"| {name} | {label} | {elapsed:.2f} | {p95:.2f} | {rss:.2f} | {pss:.2f} |")
        for mode in MODES + (["native-none"] if name == "hook" else []):
            a, b = "before-" + mode, "after-" + mode
            old, new = metrics[a], metrics[b]
            sample_a, sample_b = row["samples"][a], row["samples"][b]
            wins = sum(median(turns(name, x)) > median(turns(name, y))
                       for x, y in zip(sample_a["time"], sample_b["time"], strict=True))
            change = 100 * (new[0] / old[0] - 1)
            bounds = "n/a"
            if report["runs"] >= 20:
                lo, hi = interval(name, sample_a, sample_b)
                bounds = f"[{lo:+.1f}, {hi:+.1f}]"
            paired.append(f"| {name} | {mode} | {change:+.1f} | {bounds} | {wins}/{report['runs']} | "
                          f"{new[1] - old[1]:+.2f} | {new[2] - old[2]:+.2f} |")
    print("\n| Case | Mode | Time Δ % | 95% interval | Faster rounds | RSS Δ MiB | PSS Δ MiB |")
    print("| --- | --- | ---: | ---: | ---: | ---: | ---: |")
    print("\n".join(paired))


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("Usage: python3 bench/plugin-pgo/report.py report.json")
    summarize(json.loads(Path(sys.argv[1]).read_text()))
