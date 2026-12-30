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

    def test_plugin_peak_counts_shared_mappings_once_and_keeps_the_raw_peak(self):
        def step(rss, host, raw, shared):
            return dict(peakKiB=dict(Rss=rss, HostRss=host, WorkerRss=rss - host, Pss=rss - 8, RawRss=raw),
                        duplicateVM=shared, observations=10, excluded=1, cpuMs=2.5, hosts=["/plugin/pi-plugin"])

        # The largest uncorrected peak and the largest actual peak can occur in different processes.
        measured = bench.memory_summary([step(120, 20, 210, 3), step(140, 16, 160, 1)])
        self.assertEqual(measured["peakKiB"], dict(Rss=140, HostRss=20, WorkerRss=124, Pss=132, RawRss=210))
        self.assertEqual(measured["duplicateVM"], 4)
        self.assertEqual(measured["observations"], 20)
        self.assertEqual(measured["cpuMs"], 5)

    def test_plugin_memory_distinguishes_denied_kcmp_from_no_duplicate(self):
        probe = dict(shares_vm=lambda *_: True, INTERVAL_MS=3)
        with patch.object(bench.platform, "machine", return_value="x86_64"), \
             patch.object(bench.os, "access", return_value=True), \
             patch.object(bench.runpy, "run_path", return_value=probe):
            self.assertEqual(bench.plugin_probe_interval(), 3)

            def denied(*_):
                raise PermissionError("kcmp is blocked")

            probe["shares_vm"] = denied
            self.assertIsNone(bench.plugin_probe_interval())

    def test_separate_pass_requires_the_expected_host_and_uses_only_uninstrumented_times(self):
        name = "basic-native-plugin"
        case = bench.with_plugin(CASES)[name]
        args = SimpleNamespace(runs=1, warmup=0, compare_builds=False, catalog_size=1)
        record = dict(peakKiB=dict(Rss=120, Pss=100, RawRss=180), hosts=[],
                      duplicateVM=1, observations=3, excluded=0, cpuMs=12)

        async def sample(*args, watch_rss=True, memory_steps=None):
            if memory_steps is None:
                self.assertFalse(watch_rss)
                return [11], 0, {}
            memory_steps.append(record)
            return [999], 120, {}

        def measure():
            return asyncio.run(bench.measure_case(SimpleNamespace(), name, case, args, {"native": {}},
                                                  [["native"]], "/plugin/pi-plugin"))

        with patch.object(bench, "sample", sample), patch("builtins.print"):
            for hosts in ([], ["/plugin/other"]):
                record["hosts"] = hosts
                with self.assertRaisesRegex(ValueError, "unexpected plugin processes"):
                    measure()
            record["hosts"] = ["/plugin/pi-plugin"]
            stats = measure()["native"]
        self.assertEqual(stats["samplesMs"], [11])
        self.assertEqual(stats["peakRssKiB"]["samples"], [120])
        self.assertEqual(stats["peakPssKiB"]["samples"], [100])
        self.assertEqual(stats["peakRawRssKiB"]["samples"], [180])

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

    def test_large_catalog_preserves_the_selected_model_and_adds_distinct_ids(self):
        models = bench.fixture_models(500)
        self.assertEqual(models[:1], [dict(id="fixture-model", contextWindow=32000, maxTokens=1024)])
        self.assertEqual(len(models), 500)
        self.assertEqual(len({m["id"] for m in models}), 500)

    def test_long_rpc_checks_the_full_history_and_retains_only_the_latest_prompt(self):
        case = bench.rpc_case(CASES["rpc-warm"], 500)
        self.assertEqual(len(case["turns"]), 500)
        self.assertEqual(len(CASES["rpc-warm"]["turns"]), 6)
        messages = [dict(role="system", content="fixture"), *case["history"][:-1]]
        for corrupt in (False, True):
            request = dict(messages=messages.copy())
            if corrupt:
                request["messages"][2] = dict(role="assistant", content="wrong first reply")
            bench.check_rpc_history(request, case["history"], 500)
            self.assertEqual(request["historyMatches"], not corrupt)
            self.assertEqual(request["messages"], [messages[-1]])

    def test_build_comparison_balances_pair_order(self):
        labels = ["before", "regular", "pgo"]
        order = bench.build_order(labels)
        self.assertEqual(len(set(map(tuple, order))), 6)
        for i, label in enumerate(labels):
            for other in labels[i + 1:]:
                first = sum(order[n % 6].index(label) < order[n % 6].index(other) for n in range(40))
                self.assertEqual(first, 20)

    @unittest.skipUnless(shutil.which("bwrap") and (NATIVE / "pi-native").is_file(), "needs bwrap and native build")
    def test_comparison_uses_separate_report_and_measures_process_cpu(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            env = dict(os.environ, PI_SCRIPTC_OUT=tmp)
            command = [SCRIPT, "--compare-builds", *([NATIVE.parent] * 3)]
            run = subprocess.run([*command, "--scenario", "rpc-warm", "--runs", "2", "--warmup", "0"],
                                 capture_output=True, env=env, timeout=60)
            self.assertEqual(run.returncode, 0, run.stderr)
            self.assertIn(b"input executables are identical", run.stderr)
            self.assertFalse((out / "benchmark-no-node/report.json").exists())
            report = out / "benchmark-no-node/comparison.json"
            data = json.loads(report.read_bytes())
            self.assertEqual(data["schema"], "pi-scriptc/native-build-comparison@1")
            self.assertEqual(data["order"], bench.build_order(["before", "regular", "pgo"]))
            row, = data["scenarios"]
            for label in ("before", "regular", "pgo"):
                self.assertEqual(data["workers"][label]["sha256"], bench.digest(NATIVE / "pi-native"))
                self.assertEqual(len(row[label]["samplesMs"]), 10)
                self.assertEqual(len(row[label]["peakRssKiB"]["samples"]), 2)
                cpu = row[label]["sampleCpuMs"]
                self.assertEqual(len(cpu["samples"]), 2)
                self.assertGreater(min(cpu["samples"]), 0)
                if label != "before":
                    for metric, count in (("fasterThanBefore", 10), ("lowerPeakThanBefore", 2), ("lessCpuThanBefore", 2)):
                        self.assertIn(row[label][metric], range(count + 1))

            run = subprocess.run([*command, "--catalog-size", "4", "--scenario", "print", "--runs", "1", "--warmup", "0"],
                                 capture_output=True, env=env, timeout=30)
            self.assertEqual(run.returncode, 0, run.stderr)
            large = json.loads(report.with_name("comparison-4-models.json").read_bytes())
            self.assertEqual(large["catalogSize"], 4)
            self.assertEqual(json.loads(report.read_bytes()), data)

            run = subprocess.run([*command, "--rpc-turns", "12", "--runs", "1", "--warmup", "0"],
                                 capture_output=True, env=env, timeout=30)
            self.assertEqual(run.returncode, 0, run.stderr)
            extended = json.loads(report.with_name("comparison-12-turns.json").read_bytes())
            self.assertEqual(extended["rpcTurns"], 12)
            history, = extended["scenarios"]
            self.assertEqual(history["name"], "rpc-warm")
            self.assertEqual(len(history["pgo"]["samplesMs"]), 11)
            self.assertEqual(len(history["pgo"]["peakRssKiB"]["samples"]), 1)
            self.assertEqual(json.loads(report.read_bytes()), data)

            # A stale ICU file must not change a previous successful comparison.
            original = report.read_bytes()
            native = out / "native"
            native.mkdir()
            for name in ("pi-native", "pi-package"):
                (native / name).symlink_to(NATIVE / name)
            (native / "icudt-stale.dat").write_bytes(b"stale")
            run = subprocess.run([SCRIPT, "--compare-builds", NATIVE.parent, NATIVE.parent, out],
                                 capture_output=True, env=env, timeout=15)
            self.assertNotEqual(run.returncode, 0)
            self.assertIn(b"ICU files differ", run.stderr)
            self.assertEqual(report.read_bytes(), original)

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
            plugin = os.getenv("PI_SCRIPTC_TEST_WORD_COUNT")
            if plugin:
                run = subprocess.run([SCRIPT, "--plugin", plugin, "--runs", "2", "--warmup", "0"],
                                     capture_output=True, env=env, timeout=60)
                self.assertEqual(run.returncode, 0, run.stderr)
                data = json.loads(report.with_name("plugin.json").read_bytes())
                rows = data["scenarios"]
                self.assertEqual([s["name"] for s in rows], [*CASES, "basic-native-plugin"])
                if data["memory"]["separatePass"]:
                    self.assertEqual(data["memory"]["deduplication"], "KCMP_VM")
                    self.assertIn(b"peak PSS", run.stdout)
                    for row in rows:
                        stats = row["native"]
                        self.assertEqual(len(stats["memorySamples"]), 2)
                        for i, sample in enumerate(stats["memorySamples"]):
                            peak = sample["peakKiB"]
                            self.assertEqual(peak["Rss"], stats["peakRssKiB"]["samples"][i])
                            self.assertGreaterEqual(peak["RawRss"], peak["Rss"])
                            self.assertGreaterEqual(peak["Rss"], peak["Pss"])
                            self.assertGreater(peak["Pss"], 0)
                            self.assertEqual(peak["HostRss"] > 0, row["name"] == "basic-native-plugin")
                else:
                    self.assertIsNone(data["memory"]["deduplication"])
                    self.assertIn(b"raw RSS", run.stderr)
                self.assertEqual(report.read_bytes(), original)
            for invalid in (["--runs", "0"], ["--scenario", "basic-native-plugin"], ["--plugin", "/nonexistent"], ["--warmup", "-1"], ["--catalog-size", "0"],
                            ["--rpc-turns", "1"], ["--rpc-turns", "2", "--scenario", "print"],
                            ["--scenario", "dynamic-edge-cases"]):
                run = subprocess.run([SCRIPT, *invalid], capture_output=True, env=env, timeout=10)
                self.assertNotEqual(run.returncode, 0)
                self.assertEqual(report.read_bytes(), original)


if __name__ == "__main__":
    unittest.main()
