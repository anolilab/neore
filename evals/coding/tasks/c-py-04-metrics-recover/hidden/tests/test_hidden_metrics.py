import io
import json
import os
import shutil
import tempfile
import unittest

from ingest.cli import main
from ingest.metrics import Metrics


class HiddenMetricsTests(unittest.TestCase):
    def test_nearest_rank_percentiles(self):
        metrics = Metrics()
        for value in (50, 15, 40, 20, 35):
            metrics.observe("latency", value)
        self.assertEqual(metrics.percentile("latency", 0), 15)
        self.assertEqual(metrics.percentile("latency", 30), 20)
        self.assertEqual(metrics.percentile("latency", 40), 20)
        self.assertEqual(metrics.percentile("latency", 50), 35)
        self.assertEqual(metrics.percentile("latency", 95), 50)
        self.assertEqual(metrics.percentile("latency", 100), 50)

    def test_a_single_value_is_every_percentile(self):
        metrics = Metrics()
        metrics.observe("x", 7.5)
        self.assertEqual([metrics.percentile("x", p) for p in (0, 1, 50, 100)], [7.5, 7.5, 7.5, 7.5])

    def test_errors(self):
        metrics = Metrics()
        with self.assertRaises(ValueError) as caught:
            metrics.percentile("nothing", 50)
        self.assertEqual(str(caught.exception), "no observations for nothing")
        metrics.observe("x", 1)
        for bad in (-1, 100.5):
            with self.assertRaises(ValueError) as caught:
                metrics.percentile("x", bad)
            self.assertEqual(str(caught.exception), "percentile must be between 0 and 100")

    def test_timed_blocks_are_observed(self):
        ticks = iter([0.0, 1.0, 10.0, 13.0, 20.0, 22.0])
        metrics = Metrics(clock=lambda: next(ticks))
        for _ in range(3):
            with metrics.time("stage"):
                pass
        self.assertEqual(metrics.percentile("stage", 50), 2.0)
        self.assertEqual(metrics.percentile("stage", 100), 3.0)
        self.assertEqual(metrics.percentile("stage", 0), 1.0)
        self.assertEqual(metrics.snapshot()["timings"]["stage"], {"count": 3, "total": 6.0, "max": 3.0})

    def test_counters_are_untouched(self):
        metrics = Metrics()
        metrics.count("a", 2)
        metrics.observe("a", 100)
        self.assertEqual(metrics.counter("a"), 2)
        self.assertEqual(metrics.snapshot()["counters"], {"a": 2})


class HiddenStatsCommandTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir)

    def settings(self, records, batch):
        source = os.path.join(self.dir, "in.jsonl")
        with open(source, "w", encoding="utf-8") as handle:
            for number in range(records):
                handle.write(json.dumps({"id": f"e{number}", "at": "2026-01-01T00:00:00Z", "kind": "click"}) + "\n")
            handle.write(json.dumps({"id": "bad", "at": "later", "kind": "click"}) + "\n")
        path = os.path.join(self.dir, "ingest.ini")
        with open(path, "w", encoding="utf-8") as handle:
            handle.write(f"[source]\nkind = file\npath = {source}\n[pipeline]\nbatch_size = {batch}\n")
        return path

    def test_stats_prints_counters_and_stages(self):
        out = io.StringIO()
        self.assertEqual(main(["stats", "--config", self.settings(6, 4)], env={}, out=out), 0)
        lines = out.getvalue().strip().splitlines()
        self.assertEqual(len(lines), 1)
        data = json.loads(lines[0])
        self.assertEqual(data["counters"], {"batches": 2, "invalid": 1, "read": 7, "written": 6})
        self.assertEqual(sorted(data["stages"]), ["validate", "write"])
        self.assertEqual(data["stages"]["validate"]["count"], 7)
        self.assertEqual(data["stages"]["write"]["count"], 2)
        for stage in data["stages"].values():
            self.assertEqual(sorted(stage), ["count", "p50", "p95"])
            self.assertIsInstance(stage["p50"], float)
            self.assertTrue(0 <= stage["p50"] <= stage["p95"])

    def test_run_still_prints_only_the_counters(self):
        out = io.StringIO()
        self.assertEqual(main(["run", "--config", self.settings(3, 2)], env={}, out=out), 0)
        self.assertEqual(json.loads(out.getvalue()), {"batches": 2, "invalid": 1, "read": 4, "written": 3})

    def test_stats_needs_a_config(self):
        with self.assertRaises(SystemExit):
            main(["stats"], env={})


if __name__ == "__main__":
    unittest.main()
