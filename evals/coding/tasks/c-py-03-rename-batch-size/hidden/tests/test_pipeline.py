import unittest

from ingest.config import load
from ingest.errors import ConfigError, ValidationError
from ingest.metrics import Metrics
from ingest.pipeline import Pipeline, build
from ingest.sinks import MemorySink
from ingest.sources import ListSource


def item(id, kind="click", **extra):
    data = {"id": id, "at": "2026-01-01T00:00:00Z", "kind": kind, "amount": 1}
    data.update(extra)
    return data


class PipelineTests(unittest.TestCase):
    def test_runs_in_batches(self):
        sink = MemorySink()
        counters = Pipeline(ListSource([item(str(i)) for i in range(7)]), sink, batch_limit=3).run()
        self.assertEqual([len(b) for b in sink.batches], [3, 3, 1])
        self.assertEqual(counters, {"read": 7, "written": 7, "batches": 3})

    def test_invalid_records_are_skipped_and_counted(self):
        sink = MemorySink()
        pipeline = Pipeline(ListSource([item("a"), item("b", amount=9_999_999), item("c")]), sink)
        counters = pipeline.run()
        self.assertEqual(counters["invalid"], 1)
        self.assertEqual([r.id for r in sink.records], ["a", "c"])
        self.assertEqual(pipeline.errors[0][0], "b")

    def test_stop_policy_raises(self):
        pipeline = Pipeline(ListSource([item("a"), item("b", at="never")]), MemorySink(), on_error="stop")
        with self.assertRaises(ValidationError):
            pipeline.run()

    def test_transforms_apply(self):
        sink = MemorySink()
        source = ListSource([item("a", kind=" Click ", user="u1", blank=""), item("b", user="u1"), item("c", user="u2")])
        Pipeline(source, sink, dedupe_key="user", fields=["user"]).run()
        self.assertEqual([(r.id, r.kind, r.attrs) for r in sink.records], [("a", "click", {"user": "u1"}), ("c", "click", {"user": "u2"})])

    def test_metrics_record_stage_timings(self):
        ticks = iter(range(100))
        metrics = Metrics(clock=lambda: float(next(ticks)))
        Pipeline(ListSource([item("a"), item("b")]), MemorySink(), metrics=metrics).run()
        timings = metrics.snapshot()["timings"]
        self.assertEqual(timings["validate"]["count"], 2)
        self.assertEqual(timings["write"]["count"], 1)

    def test_batch_limit_must_be_positive(self):
        with self.assertRaises(ConfigError):
            Pipeline(ListSource([]), MemorySink(), batch_limit=0)

    def test_build_from_settings(self):
        config = load("[pipeline]\nbatch_limit = 2\ndedupe_key = id\n")
        pipeline = build(config, records=[item("a"), item("a"), item("b"), item("c")])
        counters = pipeline.run()
        self.assertEqual((counters["written"], counters["batches"]), (3, 2))
        with self.assertRaises(ConfigError):
            build(load("[source]\nkind = http\nurl = http://x\n"))


class MetricsTests(unittest.TestCase):
    def test_counters_and_timers(self):
        ticks = iter([0.0, 2.0, 10.0, 11.0])
        metrics = Metrics(clock=lambda: next(ticks))
        metrics.count("a")
        metrics.count("a", 4)
        with metrics.time("stage"):
            pass
        with metrics.time("stage"):
            pass
        snapshot = metrics.snapshot()
        self.assertEqual(snapshot["counters"], {"a": 5})
        self.assertEqual(snapshot["timings"]["stage"], {"count": 2, "total": 3.0, "max": 2.0})
        self.assertEqual(metrics.counter("missing"), 0)


if __name__ == "__main__":
    unittest.main()
