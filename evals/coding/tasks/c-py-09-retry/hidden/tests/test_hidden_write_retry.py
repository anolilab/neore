import contextlib
import io
import json
import os
import shutil
import tempfile
import unittest

from ingest.cli import main
from ingest.config import load
from ingest.errors import ConfigError, SinkError
from ingest.metrics import Metrics
from ingest.pipeline import Pipeline, build
from ingest.sources import ListSource


def rec(id, **extra):
    data = {"id": id, "at": "2026-01-01T00:00:00Z", "kind": "click", "amount": 1}
    data.update(extra)
    return data


class FakeSink:
    """Keeps the ids of the batches it accepted and raises a SinkError on the writes whose number (counted from 1) is in `fail_on`.

    `seen` holds the ids of every batch it was given, failed or not. With `keep_first` a failing write keeps the first record of its batch before it raises;
    with `consume` every write takes the records out of the list it was given, as a sink that works through its batch may.
    """

    def __init__(self, fail_on=(), error=None, keep_first=False, consume=False):
        self.fail_on, self.error, self.keep_first, self.consume = set(fail_on), error, keep_first, consume
        self.calls, self.batches, self.seen, self.kept, self.closed = 0, [], [], [], 0
        self.failure = None

    def write(self, batch):
        self.calls += 1
        self.seen.append([record.id for record in batch])
        failing = self.calls in self.fail_on
        if failing and self.keep_first:
            self.kept.append(batch[0].id)
        ids = [record.id for record in batch]
        if self.consume:
            del batch[:]
        if failing:
            self.failure = self.error if self.error is not None else SinkError("the sink is down")
            raise self.failure
        self.batches.append(ids)

    def close(self):
        self.closed += 1


class CountingSource:
    """Gives the records it was built with, and says how many it has given when it is asked for the next one."""

    def __init__(self, items):
        self.items, self.pulled, self.iterations = items, 0, 0

    def __iter__(self):
        self.iterations += 1
        for record in ListSource(self.items):
            self.pulled += 1
            yield record


class WatchingSink(FakeSink):
    """A FakeSink that notes how many records its source had given at each write."""

    def __init__(self, source, **kwargs):
        super().__init__(**kwargs)
        self.source, self.pulled_at = source, []

    def write(self, batch):
        self.pulled_at.append(self.source.pulled)
        super().write(batch)


def pipeline_of(items, sink, **kwargs):
    pauses = []
    kwargs.setdefault("batch_limit", 2)
    kwargs.setdefault("write_pause", 0.25)
    pipeline = Pipeline(ListSource(items), sink, sleep=pauses.append, **kwargs)
    return pipeline, pauses


class HiddenWriteRetryTests(unittest.TestCase):
    def test_without_write_retries_a_failing_write_ends_the_run_as_before(self):
        sink = FakeSink(fail_on=[2])
        pipeline, pauses = pipeline_of([rec("a"), rec("b"), rec("c")], sink)
        with self.assertRaises(SinkError) as raised:
            pipeline.run()
        self.assertIs(raised.exception, sink.failure)
        self.assertEqual((sink.calls, pauses, sink.closed), (2, [], 1))
        self.assertEqual(pipeline.metrics.snapshot()["counters"], {"batches": 1, "read": 3, "written": 2})

    def test_every_repeat_waits_the_same_pause(self):
        sink = FakeSink(fail_on=[1, 2, 3])
        pipeline, pauses = pipeline_of([rec("a"), rec("b"), rec("c")], sink, write_retries=3)
        counters = pipeline.run()
        self.assertEqual(pauses, [0.25, 0.25, 0.25])
        self.assertEqual(sink.batches, [["a", "b"], ["c"]])
        self.assertEqual(counters, {"batches": 2, "read": 3, "retries": 3, "written": 3})

    def test_a_zero_pause_is_still_passed_to_sleep(self):
        sink = FakeSink(fail_on=[1, 2])
        pipeline, pauses = pipeline_of([rec("a"), rec("b")], sink, write_retries=2, write_pause=0)
        pipeline.run()
        self.assertEqual(pauses, [0, 0])
        self.assertEqual(sink.batches, [["a", "b"]])

    def test_no_pause_follows_the_last_failure_or_a_success(self):
        sink = FakeSink(fail_on=[2, 3, 4])
        pipeline, pauses = pipeline_of([rec("a"), rec("b"), rec("c"), rec("d")], sink, write_retries=2)
        with self.assertRaises(SinkError):
            pipeline.run()
        self.assertEqual((sink.calls, pauses), (4, [0.25, 0.25]))

    def test_when_the_last_attempt_fails_the_run_ends_with_the_error_of_the_sink(self):
        sink = FakeSink(fail_on=[2, 3, 4])
        items = [rec("a"), rec("b"), rec("c"), rec("d"), rec("e")]
        pipeline, pauses = pipeline_of(items, sink, write_retries=2)
        with self.assertRaises(SinkError) as raised:
            pipeline.run()
        self.assertIs(raised.exception, sink.failure)
        self.assertEqual(sink.closed, 1)
        self.assertEqual(sink.seen, [["a", "b"], ["c", "d"], ["c", "d"], ["c", "d"]])
        self.assertEqual(pipeline.metrics.snapshot()["counters"], {"batches": 1, "read": 4, "retries": 2, "written": 2})

    def test_an_exhausted_write_reads_nothing_more_from_the_source_whatever_the_error_policy(self):
        source = CountingSource([rec(str(n)) for n in range(8)])
        sink = WatchingSink(source, fail_on=[2, 3])
        pipeline = Pipeline(source, sink, batch_limit=2, on_error="skip", write_retries=1, write_pause=0, sleep=lambda seconds: None)
        with self.assertRaises(SinkError):
            pipeline.run()
        self.assertEqual(source.pulled, 4)
        self.assertEqual(sink.pulled_at, [2, 4, 4])
        self.assertEqual(sink.closed, 1)

    def test_only_a_sink_error_is_repeated(self):
        sink = FakeSink(fail_on=[1], error=OSError("disk"))
        pipeline, pauses = pipeline_of([rec("a"), rec("b")], sink, write_retries=3)
        with self.assertRaises(OSError):
            pipeline.run()
        self.assertEqual((sink.calls, pauses, sink.closed), (1, [], 1))
        self.assertEqual(pipeline.metrics.counter("retries"), 0)

    def test_a_repeat_sends_the_batch_as_it_was_first_given_also_when_the_sink_changes_its_list(self):
        sink = FakeSink(fail_on=[1, 2], consume=True)
        pipeline, pauses = pipeline_of([rec("a"), rec("b"), rec("c")], sink, write_retries=2)
        counters = pipeline.run()
        self.assertEqual(sink.seen, [["a", "b"], ["a", "b"], ["a", "b"], ["c"]])
        self.assertEqual(sink.batches, [["a", "b"], ["c"]])
        self.assertEqual(counters, {"batches": 2, "read": 3, "retries": 2, "written": 3})

    def test_a_sink_that_kept_part_of_a_batch_is_sent_the_whole_batch_again(self):
        sink = FakeSink(fail_on=[1], keep_first=True)
        pipeline, pauses = pipeline_of([rec("a"), rec("b")], sink, write_retries=1)
        pipeline.run()
        self.assertEqual(sink.seen, [["a", "b"], ["a", "b"]])
        self.assertEqual(sink.kept, ["a"])
        self.assertEqual(pipeline.metrics.counter("written"), 2)

    def test_the_source_is_read_once_and_a_record_is_validated_once(self):
        source = CountingSource([rec("a"), rec("b", at="never"), rec("c"), rec("d"), rec("e"), rec("f")])
        sink = WatchingSink(source, fail_on=[1, 2, 4])
        metrics = Metrics()
        pipeline = Pipeline(source, sink, batch_limit=2, write_retries=2, write_pause=0.5, sleep=lambda seconds: None, metrics=metrics)
        counters = pipeline.run()
        self.assertEqual(source.iterations, 1)
        self.assertEqual(sink.pulled_at, [3, 3, 3, 5, 5, 6])
        self.assertEqual(counters, {"batches": 3, "invalid": 1, "read": 6, "retries": 3, "written": 5})
        self.assertEqual(metrics.snapshot()["timings"]["validate"]["count"], 6)
        self.assertEqual([id for id, message in pipeline.errors], ["b"])
        self.assertEqual(sink.batches, [["a", "c"], ["d", "e"], ["f"]])

    def check_dedupe(self, key, expected):
        items = [rec("a", user="u1"), rec("b", user="u2"), rec("c", user="u1"), rec("d", user="u3"), rec("e", user="u4")]
        sink = FakeSink(fail_on=[1, 3])
        pipeline, pauses = pipeline_of(items, sink, dedupe_key=key, write_retries=1)
        counters = pipeline.run()
        self.assertEqual(sink.batches, expected)
        self.assertEqual(sink.seen[0], sink.seen[1])
        self.assertEqual(counters, {"batches": len(expected), "read": 5, "retries": 2, "written": sum(len(batch) for batch in expected)})

    def test_dedupe_does_not_drop_the_records_of_a_repeated_batch(self):
        self.check_dedupe("user", [["a", "b"], ["d", "e"]])

    def test_dedupe_on_the_id_does_not_drop_the_records_of_a_repeated_batch(self):
        self.check_dedupe("id", [["a", "b"], ["c", "d"], ["e"]])

    def test_a_run_in_which_no_write_failed_has_no_retries_counter(self):
        sink = FakeSink()
        pipeline, pauses = pipeline_of([rec("a"), rec("b"), rec("c")], sink, write_retries=3)
        self.assertEqual(pipeline.run(), {"batches": 2, "read": 3, "written": 3})
        self.assertEqual(pauses, [])

    def test_the_write_timing_has_one_entry_for_each_attempt(self):
        ticks = iter(range(1000))
        metrics = Metrics(clock=lambda: float(next(ticks)))
        sink = FakeSink(fail_on=[1, 2])
        pipeline, pauses = pipeline_of([rec("a"), rec("b"), rec("c")], sink, write_retries=2, metrics=metrics)
        pipeline.run()
        entry = metrics.snapshot()["timings"]["write"]
        self.assertEqual((entry["count"], entry["total"], entry["max"]), (4, 4.0, 1.0))

    def test_the_settings_are_read_like_every_other_setting(self):
        config = load("", {})
        self.assertEqual((config.get("pipeline", "write_retries"), config.get("pipeline", "write_pause")), (0, 1.0))
        config = load("[pipeline]\nwrite_retries = 3\nwrite_pause = 250ms\n", {})
        self.assertEqual((config.get("pipeline", "write_retries"), config.get("pipeline", "write_pause")), (3, 0.25))
        config = load("[pipeline]\nwrite_retries = ${N:-4}\nwrite_pause = 2\n", {})
        self.assertEqual((config.get("pipeline", "write_retries"), config.get("pipeline", "write_pause")), (4, 2.0))
        config = load("[pipeline]\nwrite_retries = 3\n", {"INGEST_PIPELINE_WRITE_RETRIES": "6", "INGEST_PIPELINE_WRITE_PAUSE": "1m"})
        self.assertEqual((config.get("pipeline", "write_retries"), config.get("pipeline", "write_pause")), (6, 60.0))
        with self.assertRaises(ConfigError):
            load("[pipeline]\nwrite_retries = often\n", {})
        with self.assertRaises(ConfigError):
            load("[pipeline]\nwrite_pause = soon\n", {})
        self.assertEqual(load("", {}).as_dict()["pipeline"]["write_retries"], 0)

    def test_a_negative_number_of_write_retries_is_a_config_error_naming_the_setting(self):
        with self.assertRaises(ConfigError) as raised:
            Pipeline(ListSource([]), FakeSink(), write_retries=-1)
        self.assertIn("write_retries", str(raised.exception))
        with self.assertRaises(ConfigError) as raised:
            build(load("[pipeline]\nwrite_retries = -2\n", {}))
        self.assertIn("write_retries", str(raised.exception))

    def test_the_documents_describe_the_new_settings_and_the_flag(self):
        root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        with open(os.path.join(root, "docs", "config.md"), encoding="utf-8") as handle:
            config_doc = handle.read()
        for text in ("write_retries", "write_pause", "--write-retries"):
            self.assertIn(text, config_doc)
        with open(os.path.join(root, "ingest.sample.ini"), encoding="utf-8") as handle:
            sample = handle.read()
        self.assertIn("write_retries", sample)
        self.assertIn("write_pause", sample)
        config = load(sample, {})
        self.assertEqual((config.get("pipeline", "write_retries"), config.get("pipeline", "write_pause")), (0, 1.0))


class HiddenWriteRetryCommandLineTests(unittest.TestCase):
    """A jsonl sink whose folder is blocked by a file cannot be written; the pause callback removes the blocker, so the write that follows succeeds."""

    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir)
        self.blocker = os.path.join(self.dir, "out")
        self.sink = os.path.join(self.blocker, "events.jsonl")
        self.source = os.path.join(self.dir, "in.jsonl")
        with open(self.source, "w", encoding="utf-8") as handle:
            handle.write(json.dumps(rec("a")) + "\n" + json.dumps(rec("b")) + "\n")
        self.pauses = []
        self.block()

    def block(self):
        with open(self.blocker, "w", encoding="utf-8") as handle:
            handle.write("in the way")

    def unblock(self, seconds):
        self.pauses.append(seconds)
        if os.path.isfile(self.blocker):
            os.remove(self.blocker)

    def config(self, pipeline=""):
        path = os.path.join(self.dir, "ingest.ini")
        with open(path, "w", encoding="utf-8") as handle:
            handle.write(
                f"[source]\nkind = file\npath = {self.source}\n[sink]\nkind = jsonl\npath = {self.sink}\n[retry]\nattempts = 1\n[pipeline]\nbatch_size = 2\nwrite_pause = 250ms\n{pipeline}"
            )
        return path

    def run_cli(self, argv, env=None, sleep=None):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stderr(err):
            code = main(argv, env={} if env is None else env, out=out, sleep=self.unblock if sleep is None else sleep)
        return code, out.getvalue(), err.getvalue()

    def test_the_setting_repeats_a_write_on_the_command_line(self):
        code, out, err = self.run_cli(["run", "--config", self.config("write_retries = 2\n")])
        self.assertEqual((code, err), (0, ""))
        self.assertEqual(json.loads(out), {"batches": 1, "read": 2, "retries": 1, "written": 2})
        self.assertEqual(self.pauses, [0.25])
        with open(self.sink, encoding="utf-8") as handle:
            self.assertEqual([json.loads(line)["id"] for line in handle.read().splitlines()], ["a", "b"])

    def test_the_flag_wins_over_the_settings_and_the_environment_also_with_zero(self):
        config = self.config("write_retries = 3\n")
        env = {"INGEST_PIPELINE_WRITE_RETRIES": "5"}
        code, out, err = self.run_cli(["run", "--config", config, "--write-retries", "0"], env=env)
        self.assertEqual((code, out, self.pauses), (1, "", []))
        self.assertTrue(err.startswith("ingest: "))
        code, out, err = self.run_cli(["run", "--config", config, "--write-retries", "1"], env={"INGEST_PIPELINE_WRITE_RETRIES": "0"})
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out), {"batches": 1, "read": 2, "retries": 1, "written": 2})
        self.assertEqual(self.pauses, [0.25])

    def test_the_environment_wins_over_the_settings_on_the_command_line(self):
        code, out, err = self.run_cli(["run", "--config", self.config("write_retries = 0\n")], env={"INGEST_PIPELINE_WRITE_RETRIES": "1"})
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out)["retries"], 1)

    def test_an_exhausted_write_is_exit_code_one_without_counters(self):
        pauses = []
        code, out, err = self.run_cli(["run", "--config", self.config(), "--write-retries", "2"], sleep=pauses.append)
        self.assertEqual((code, out, pauses), (1, "", [0.25, 0.25]))
        self.assertTrue(err.startswith("ingest: "))

    def test_build_gives_the_pipeline_the_settings_and_the_sleep(self):
        config = load(open(self.config("write_retries = 2\n"), encoding="utf-8").read(), {})
        pipeline = build(config, env={}, sleep=self.unblock)
        self.assertEqual((pipeline.write_retries, pipeline.write_pause), (2, 0.25))
        self.assertEqual(pipeline.run(), {"batches": 1, "read": 2, "retries": 1, "written": 2})
        self.assertEqual(self.pauses, [0.25])

    def test_check_config_prints_the_new_settings_with_the_others(self):
        code, out, err = self.run_cli(["check-config", "--config", self.config("write_retries = 2\n")])
        printed = json.loads(out)["pipeline"]
        self.assertEqual((code, printed["write_retries"], printed["write_pause"]), (0, 2, 0.25))


if __name__ == "__main__":
    unittest.main()
