"""Run with python3 -B test/plugin_pgo_test.py."""
import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("plugin_memory", ROOT / "bench/plugin-pgo/memory.py")
probe = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(probe)
REPORT_SPEC = importlib.util.spec_from_file_location("plugin_report", ROOT / "bench/plugin-pgo/report.py")
report = importlib.util.module_from_spec(REPORT_SPEC)
REPORT_SPEC.loader.exec_module(report)


class AddressSpaceTests(unittest.TestCase):
    def snapshot(self, comparisons):
        # Even two processes with identical executable paths can have independent VMs.
        def memory(pid):
            rss = 100 if pid == 1001 else 90
            return "/worker", dict(Rss=rss, Pss=rss - 10, Pss_Anon=rss - 30, Pss_File=20)

        with patch.object(probe, "memory", side_effect=memory), \
             patch.object(probe, "shares_vm", side_effect=comparisons), \
             patch.object(probe, "children", side_effect=[{1002}, set()]):
            return probe.sample(1001)

    def test_same_vm_is_only_counted_once_in_rss_and_pss(self):
        _, row, hosts, shared = self.snapshot([True, True])
        self.assertTrue(shared)
        self.assertEqual(hosts, [])
        self.assertEqual((row["RawRss"], row["Rss"], row["Pss"]), (190, 100, 90))
        self.assertEqual(row["HostRss"], 0)

    def test_separate_vm_is_counted_even_when_the_path_matches(self):
        _, row, hosts, shared = self.snapshot([False, False])
        self.assertFalse(shared)
        self.assertEqual(hosts, [(1002, "/worker")])
        self.assertEqual((row["Rss"], row["Pss"], row["HostRss"]), (190, 170, 90))

    def test_transition_during_read_is_discarded(self):
        with self.assertRaises(ProcessLookupError):
            self.snapshot([True, False])

    def test_spawn_can_share_the_worker_vm_while_an_extension_host_runs(self):
        with patch.object(probe, "memory", return_value=("/worker", dict(Rss=300))), \
             patch.object(probe, "shares_vm", side_effect=lambda parent, pid: pid == 3), \
             patch.object(probe, "children", side_effect=[{2, 3}, set()]):
            _, row, hosts, shared = probe.sample(1)
        self.assertTrue(shared)
        self.assertEqual(hosts, [(2, "/worker")])
        self.assertEqual((row["RawRss"], row["Rss"], row["HostRss"]), (900, 600, 300))

    def test_unexpected_processes_do_not_silently_disappear(self):
        with patch.object(probe, "memory", return_value=("/worker", dict(Rss=300))), \
             patch.object(probe, "shares_vm", return_value=False), \
             patch.object(probe, "children", side_effect=[{2, 3}, set()]):
            with self.assertRaisesRegex(ValueError, "extra processes"):
                probe.sample(1)

    def test_several_plugin_processes_are_counted_up_to_the_expected_number(self):
        with patch.object(probe, "memory", return_value=("/plugin", dict(Rss=300))), \
             patch.object(probe, "shares_vm", return_value=False), \
             patch.object(probe, "children", side_effect=lambda pid: {2, 3} if pid == 1 else set()):
            _, row, hosts, _ = probe.sample(1, 2)
        self.assertEqual((row["Rss"], row["WorkerRss"], row["HostRss"], len(hosts)), (900, 300, 600, 2))


class ReportTests(unittest.TestCase):
    def test_bootstrap_preserves_pairs_and_excludes_each_rpc_startup(self):
        def sample(first, scale):
            return {"time": [{"rpcMs": [first] + [i * scale] * 5} for i in range(1, 21)]}

        before = sample(1, 1)
        after = sample(1000, 2)
        self.assertEqual(report.interval("rpc", before, after, iterations=100), (100, 100))

    def test_invalid_sample_counts_or_broken_order_fail_the_audit(self):
        labels = ["stock", "before-dynamic", "after-dynamic", "before-static", "after-static",
                  "before-separate", "after-separate"]
        order = {"time": [labels, labels[::-1]], "memory": [labels, labels[::-1]]}
        row = {"name": "tool", "order": order, "samples": {}}
        for label in labels:
            host = 20 if label.endswith(("dynamic", "separate")) else 0
            snapshot = dict(Rss=100 + host, RawRss=100 + host, Pss=90, HostRss=host, WorkerRss=100)
            run = dict(peakKiB=snapshot, requestsKiB=[snapshot] * 2, observations=3, duplicateVM=0)
            row["samples"][label] = {"time": [{"wallMs": 5, "rpcMs": []}] * 2, "memory": [run] * 2}
        data = dict(schema="pi-scriptc/benchmark-plugin-pgo@1", start="1", end="2", warmup=1, runs=2,
                    memory=2, scenarios=[row], selfCheck=False,
                    artifacts={"files": {"before": {"sha256": "a"}, "after": {"sha256": "b"}}})
        report.validate(data)
        order["time"][1] = labels
        with self.assertRaises(AssertionError):
            report.validate(data)
        order["time"][1] = labels[::-1]
        row["samples"]["stock"]["memory"].pop()
        with self.assertRaises(AssertionError):
            report.validate(data)


if __name__ == "__main__":
    unittest.main()
