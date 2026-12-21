"""Run with python3 -B test/benchmark_no_node_test.py."""
import asyncio
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts/benchmark-no-node.sh"
SPEC = importlib.util.spec_from_file_location("worker_bench", SCRIPT.with_suffix(".py"))
bench = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(bench)
CASES = json.loads((ROOT / "test/fixtures/worker-scenarios.json").read_text())
NATIVE = Path(os.getenv("PI_SCRIPTC_OUT", ROOT / "out")).resolve() / "native"


class BenchmarkTests(unittest.TestCase):
    def test_rss_traverses_every_thread_once_and_ignores_exited_tasks(self):
        with tempfile.TemporaryDirectory() as tmp:
            def process(pid, rss, threads):
                base = Path(tmp) / str(pid)
                base.mkdir()
                (base / "status").write_text(f"VmHWM:\t99999 kB\nVmRSS:\t{rss} kB\n")
                for tid, children in threads.items():
                    task = base / "task" / str(tid)
                    task.mkdir(parents=True)
                    if children is not None:
                        (task / "children").write_text(children)

            process(1, 1024, {1: "2 42 ", 3: "2 4 ", 7: None})
            process(2, 256, {2: "5 "})
            process(4, 128, {4: ""})
            process(5, 64, {5: ""})
            self.assertEqual(bench.tree_rss_kib(1, tmp), 1472)
            self.assertEqual(bench.tree_rss_kib(42, tmp), 0)

    def test_two_session_processes_sum_time_but_take_the_larger_rss(self):
        server = SimpleNamespace(server_port=1234)
        fake_runs = [("", 12, [], 2048, {}), ("", 14, [], 1024, {})]
        with patch.object(bench, "launch", side_effect=fake_runs), patch.object(bench, "validate"):
            times, peak, _ = asyncio.run(bench.sample(server, "session-continue", CASES["session-continue"]))
        self.assertEqual(times, [26])
        self.assertEqual(peak, 2048)

    def test_timings(self):
        samples = [100, *range(1, 20)]
        stats = bench.summarize(samples)
        self.assertEqual((stats["medianMs"], stats["p95Ms"]), (10.5, 19))
        self.assertEqual(stats["samplesMs"][0], 100)
        for invalid in ([], [0], [-1], [float("inf")], [float("nan")]):
            with self.assertRaises(ValueError):
                bench.summarize(invalid)

    def test_provider_replays_the_static_tool_in_two_chunks(self):
        turn = CASES["basic-static-tool"]["turns"][0]
        body = bench.sse(turn, 1).decode().splitlines()
        self.assertEqual(body[-2], "data: [DONE]")
        chunks = [json.loads(line[6:]) for line in body[:-2] if line]
        choices = [chunk["choices"][0] for chunk in chunks if chunk["choices"]]
        self.assertEqual(choices[-1]["finish_reason"], "tool_calls")
        parts = [c["delta"]["tool_calls"][0]["function"] for c in choices if "tool_calls" in c["delta"]]
        self.assertEqual(len(parts), 2)
        self.assertEqual(parts[0]["name"], "word_count")
        self.assertEqual(json.loads("".join(p["arguments"] for p in parts)), turn["toolCalls"][0]["arguments"])

    def test_missing_or_wrong_output_never_counts_as_a_sample(self):
        request = {"model": "fixture-model", "messages": [{"role": "user", "content": "say hello"}]}
        for outputs, requests in [(["hello world\n"], []), (["wrong\n"], [request])]:
            with self.assertRaises(ValueError):
                bench.validate("print", CASES["print"], outputs, requests, None)

    @unittest.skipUnless(shutil.which("bwrap") and (NATIVE / "pi-native").is_file(), "needs bwrap and native build")
    def test_isolated_distribution_and_report(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            (out / "native").symlink_to(NATIVE)
            # The host can have a toolchain and sidecar. Neither should be visible to the isolated worker.
            env = dict(os.environ, PI_SCRIPTC_OUT=tmp, PI_SCRIPTC_NODE="/unusable", PI_SCRIPTC_EXT_HOST="/unusable")
            command = [SCRIPT, "--runs", "2", "--warmup", "1"]
            run = subprocess.run(command, capture_output=True, env=env, timeout=90)
            self.assertEqual(run.returncode, 0, run.stderr)
            report = out / "benchmark-no-node/report.json"
            original = report.read_bytes()
            data = json.loads(original)
            self.assertEqual(data["schema"], "pi-scriptc/benchmark-no-node@2")
            self.assertEqual(data["memory"], dict(source="linux-procfs", intervalMs=5, scope="worker-process-tree"))
            rows = data["scenarios"]
            self.assertEqual([s["name"] for s in rows], list(CASES))
            for row in rows:
                n = 10 if row["name"] == "rpc-warm" else 2
                self.assertEqual(len(row["native"]["samplesMs"]), n)
                rss = row["native"]["peakRssKiB"]
                self.assertEqual(len(rss["samples"]), 2)
                self.assertGreater(min(rss["samples"]), 0)
                self.assertEqual(rss["median"], sum(rss["samples"]) / 2)
                self.assertEqual(rss["p95"], max(rss["samples"]))
                self.assertNotIn("node", row)
            for invalid in (["--runs", "0"], ["--warmup", "-1"], ["--scenario", "dynamic-edge-cases"]):
                run = subprocess.run([SCRIPT, *invalid], capture_output=True, env=env, timeout=10)
                self.assertNotEqual(run.returncode, 0)
                self.assertEqual(report.read_bytes(), original)


if __name__ == "__main__":
    unittest.main()
