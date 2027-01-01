import contextlib
import io
import json
import os
import shutil
import tempfile
import unittest

from ingest.cli import main
from ingest.config import load
from ingest.errors import IngestError, SinkError, SourceError, ValidationError
from ingest.pipeline import Pipeline, build
from ingest.sinks import MemorySink
from ingest.sources import ListSource


def rec(id, **extra):
    data = {"id": id, "at": "2026-01-01T00:00:00Z", "kind": "click", "amount": 1}
    data.update(extra)
    return data


def bad(id):
    return rec(id, at="never")


class FakeSink:
    """A sink that keeps what it was given and raises a SinkError on the writes whose number (counted from 1) is in `fail_on`."""

    def __init__(self, fail_on=()):
        self.fail_on, self.calls, self.batches, self.closed = set(fail_on), 0, [], False

    def write(self, batch):
        self.calls += 1
        if self.calls in self.fail_on:
            raise SinkError("the sink is down")
        self.batches.append([record.id for record in batch])

    def close(self):
        self.closed = True

    @property
    def ids(self):
        return [id for batch in self.batches for id in batch]


class SpySource:
    def __init__(self, items):
        self.items, self.iterated = items, False

    def __iter__(self):
        self.iterated = True
        return iter(ListSource(self.items))


class HiddenCheckpointTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir)
        self.checkpoint = os.path.join(self.dir, "state", "cp.json")

    def path(self, name):
        return os.path.join(self.dir, name)

    def write(self, name, text):
        with open(self.path(name), "w", encoding="utf-8", newline="") as handle:
            handle.write(text)
        return self.path(name)

    def saved(self):
        with open(self.checkpoint, encoding="utf-8") as handle:
            return handle.read()

    def position(self):
        return json.loads(self.saved())["position"]

    def pipeline(self, items, sink=None, size=2, **kwargs):
        sink = FakeSink() if sink is None else sink
        return Pipeline(ListSource(items), sink, batch_limit=size, checkpoint_path=self.checkpoint, **kwargs), sink

    def run_cli(self, argv, env=None):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stderr(err):
            code = main(argv, env={} if env is None else env, out=out)
        return code, out.getvalue(), err.getvalue()

    # the delivered rule

    def test_a_batch_in_flight_when_the_sink_fails_is_read_again(self):
        items = [rec(str(n)) for n in range(1, 7)]
        first, down = self.pipeline(items, FakeSink(fail_on={2}))
        with self.assertRaises(SinkError):
            first.run()
        self.assertEqual(down.ids, ["1", "2"])
        self.assertEqual(self.saved(), '{"position": 2}\n')
        second, sink = self.pipeline(items)
        counters = second.run()
        self.assertEqual(sink.ids, ["3", "4", "5", "6"])
        self.assertEqual(counters, {"batches": 2, "read": 4, "resumed": 2, "written": 4})
        self.assertEqual(self.saved(), '{"position": 6}\n')

    def test_a_sink_that_fails_on_the_first_batch_leaves_no_file(self):
        items = [rec(str(n)) for n in range(1, 6)]
        first, _ = self.pipeline(items, FakeSink(fail_on={1}))
        with self.assertRaises(SinkError):
            first.run()
        self.assertFalse(os.path.exists(self.checkpoint))
        second, sink = self.pipeline(items)
        self.assertEqual(second.run()["resumed"], 0)
        self.assertEqual(sink.ids, ["1", "2", "3", "4", "5"])

    def test_records_waiting_for_their_batch_when_the_stop_policy_ends_the_run_are_read_again(self):
        first, sink = self.pipeline([rec("a"), rec("b"), bad("c"), rec("d")], size=3, on_error="stop")
        with self.assertRaises(ValidationError):
            first.run()
        self.assertEqual(sink.ids, [])
        self.assertFalse(os.path.exists(self.checkpoint))
        second, sink = self.pipeline([rec("a"), rec("b"), rec("c"), rec("d")], size=3, on_error="stop")
        second.run()
        self.assertEqual(sink.ids, ["a", "b", "c", "d"])

    def test_a_stop_after_a_delivered_batch_keeps_that_batch_as_the_position(self):
        first, sink = self.pipeline([rec("a"), rec("b"), rec("c"), bad("d"), rec("e")], on_error="stop")
        with self.assertRaises(ValidationError):
            first.run()
        self.assertEqual(sink.ids, ["a", "b"])
        self.assertEqual(self.saved(), '{"position": 2}\n')
        second, sink = self.pipeline([rec("a"), rec("b"), rec("c"), rec("d"), rec("e")], on_error="stop")
        second.run()
        self.assertEqual(sink.ids, ["c", "d", "e"])

    def test_a_source_that_fails_midway_leaves_the_records_in_flight_undelivered(self):
        text = line_of("a") + line_of("b") + line_of("c") + "this is not json\n"
        source = self.write("in.jsonl", text)
        settings = f"[source]\nkind = file\npath = {source}\n[pipeline]\nbatch_size = 5\ncheckpoint_path = {self.checkpoint}\n[retry]\nattempts = 1\ndelay = 0s\n"
        with self.assertRaises(SourceError):
            build(load(settings, {}), env={}).run()
        self.assertFalse(os.path.exists(self.checkpoint))
        self.write("in.jsonl", line_of("a") + line_of("b") + line_of("c") + line_of("d"))
        pipeline = build(load(settings, {}), env={})
        self.assertEqual(pipeline.run(), {"batches": 1, "read": 4, "resumed": 0, "written": 4})

    def test_a_sink_that_fails_from_the_start_loses_nothing_on_the_command_line(self):
        source = self.write("in.jsonl", "".join(line_of(f"e{n}") for n in range(5)))
        blocker = self.write("blocker", "")
        out_path = os.path.join(blocker, "sub", "out.jsonl")
        settings = lambda sink: (
            f"[source]\nkind = file\npath = {source}\n[pipeline]\nbatch_size = 2\ncheckpoint_path = {self.checkpoint}\n"
            f"[sink]\nkind = jsonl\npath = {sink}\n[retry]\nattempts = 1\ndelay = 0s\n"
        )
        config = self.write("ingest.ini", settings(out_path))
        code, out, err = self.run_cli(["run", "--config", config])
        self.assertEqual((code, out), (1, ""))
        self.assertTrue(err.startswith("ingest: "))
        self.assertFalse(os.path.exists(self.checkpoint))
        good = self.path("out.jsonl")
        config = self.write("ingest.ini", settings(good))
        code, out, _ = self.run_cli(["run", "--config", config])
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out), {"batches": 3, "read": 5, "resumed": 0, "written": 5})
        with open(good, encoding="utf-8") as handle:
            self.assertEqual(len(handle.read().splitlines()), 5)

    def test_another_batch_size_may_continue_the_run(self):
        items = [rec(str(n)) for n in range(1, 8)]
        first, _ = self.pipeline(items, FakeSink(fail_on={2}), size=3)
        with self.assertRaises(SinkError):
            first.run()
        self.assertEqual(self.position(), 3)
        second, sink = self.pipeline(items, size=2)
        second.run()
        self.assertEqual(sink.batches, [["4", "5"], ["6", "7"]])

    # the position counts records read

    def test_an_invalid_record_before_the_position_still_counts(self):
        items = [rec("1"), bad("2"), rec("3"), rec("4"), rec("5")]
        first, _ = self.pipeline(items, FakeSink(fail_on={2}))
        with self.assertRaises(SinkError):
            first.run()
        self.assertEqual(self.saved(), '{"position": 3}\n')
        second, sink = self.pipeline(items)
        counters = second.run()
        self.assertEqual(sink.ids, ["4", "5"])
        self.assertEqual(counters, {"batches": 1, "read": 2, "resumed": 3, "written": 2})
        self.assertEqual(second.errors, [])

    def test_a_record_that_dedupe_dropped_before_the_position_still_counts(self):
        items = [rec("1", user="u"), rec("2", user="u"), rec("3", user="v"), rec("4", user="w"), rec("5", user="x")]
        first, sink = self.pipeline(items, FakeSink(fail_on={2}), dedupe_key="user")
        with self.assertRaises(SinkError):
            first.run()
        self.assertEqual(sink.ids, ["1", "3"])
        self.assertEqual(self.position(), 3)
        second, sink = self.pipeline(items, dedupe_key="user")
        second.run()
        self.assertEqual(sink.ids, ["4", "5"])

    def test_the_position_of_a_failed_run_is_that_of_its_last_delivered_batch(self):
        items = [rec("a"), rec("b"), bad("c"), rec("d"), rec("e"), rec("f")]
        first, sink = self.pipeline(items, FakeSink(fail_on={3}))
        with self.assertRaises(SinkError):
            first.run()
        self.assertEqual(sink.ids, ["a", "b", "d", "e"])
        self.assertEqual(self.position(), 5)

    def test_a_run_that_reaches_the_end_records_the_records_left_out_after_its_last_batch(self):
        first, sink = self.pipeline([rec("a"), rec("b"), bad("c")])
        first.run()
        self.assertEqual(sink.ids, ["a", "b"])
        self.assertEqual(self.saved(), '{"position": 3}\n')
        second, sink = self.pipeline([rec("a"), rec("b"), bad("c")])
        counters = second.run()
        self.assertEqual(counters, {"resumed": 3})
        self.assertEqual(second.errors, [])
        self.assertEqual(sink.batches, [])

    def test_a_run_that_delivers_nothing_still_records_what_it_read(self):
        first, _ = self.pipeline([bad("a"), bad("b")])
        self.assertEqual(first.run(), {"invalid": 2, "read": 2, "resumed": 0})
        self.assertEqual(self.saved(), '{"position": 2}\n')

    def test_a_run_that_found_nothing_new_has_only_the_resumed_counter(self):
        items = [rec(str(n)) for n in range(3)]
        self.pipeline(items)[0].run()
        before = self.saved()
        second, sink = self.pipeline(items)
        self.assertEqual(second.run(), {"resumed": 3})
        self.assertEqual(sink.batches, [])
        self.assertEqual(self.saved(), before)

    # what the file holds

    def test_the_file_is_replaced_not_appended_and_its_folders_are_made(self):
        os.makedirs(os.path.dirname(self.checkpoint))
        self.write(os.path.join("state", "cp.json"), '{"position": 1}' + " " * 200 + "\n")
        self.pipeline([rec("a"), rec("b"), rec("c")])[0].run()
        self.assertEqual(self.saved(), '{"position": 3}\n')
        nested = os.path.join(self.dir, "deep", "er", "cp.json")
        Pipeline(ListSource([rec("a")]), MemorySink(), checkpoint_path=nested).run()
        with open(nested, encoding="utf-8") as handle:
            self.assertEqual(handle.read(), '{"position": 1}\n')

    def test_a_checkpoint_that_cannot_be_written_ends_the_run_naming_the_path(self):
        checkpoint = self.checkpoint

        class Blocking(FakeSink):
            def write(self, batch):
                super().write(batch)
                if os.path.isfile(checkpoint):
                    os.remove(checkpoint)
                os.makedirs(checkpoint, exist_ok=True)

        pipeline = Pipeline(ListSource([rec("a"), rec("b")]), Blocking(), batch_limit=1, checkpoint_path=checkpoint)
        with self.assertRaises(IngestError) as caught:
            pipeline.run()
        self.assertIn(checkpoint, str(caught.exception))

    def test_a_checkpoint_that_cannot_be_read_ends_the_run_naming_the_path(self):
        os.makedirs(self.checkpoint)
        source, sink = SpySource([rec("a")]), FakeSink()
        with self.assertRaises(IngestError) as caught:
            Pipeline(source, sink, checkpoint_path=self.checkpoint).run()
        self.assertIn(self.checkpoint, str(caught.exception))
        self.assertFalse(source.iterated)
        self.assertEqual(sink.calls, 0)

    def test_without_a_checkpoint_nothing_changes(self):
        sink = MemorySink()
        pipeline = Pipeline(ListSource([rec("a"), rec("b"), rec("c")]), sink, batch_limit=2)
        self.assertEqual(pipeline.checkpoint_path, "")
        self.assertEqual(pipeline.run(), {"batches": 2, "read": 3, "written": 3})
        self.assertFalse(os.path.exists(self.checkpoint))

    # continuing

    def test_a_damaged_file_ends_the_run_before_the_source_or_the_sink_is_touched(self):
        for text in ("", "not json", "[1, 2]", "{}", '{"position": -1}', '{"position": "3"}', '{"position": 1.5}', '{"position": null}'):
            os.makedirs(os.path.dirname(self.checkpoint), exist_ok=True)
            self.write(os.path.join("state", "cp.json"), text)
            source, sink = SpySource([rec("a"), rec("b")]), FakeSink()
            with self.assertRaises(IngestError) as caught:
                Pipeline(source, sink, checkpoint_path=self.checkpoint).run()
            self.assertIn("damaged", str(caught.exception))
            self.assertIn(self.checkpoint, str(caught.exception))
            self.assertFalse(source.iterated)
            self.assertEqual(sink.calls, 0)
            self.assertEqual(self.saved(), text)

    def test_a_damaged_file_is_exit_code_one_on_the_command_line(self):
        source = self.write("in.jsonl", line_of("a"))
        os.makedirs(os.path.dirname(self.checkpoint))
        self.write(os.path.join("state", "cp.json"), "garbage")
        config = self.write("ingest.ini", f"[source]\nkind = file\npath = {source}\n[pipeline]\ncheckpoint_path = {self.checkpoint}\n")
        code, out, err = self.run_cli(["run", "--config", config])
        self.assertEqual((code, out), (1, ""))
        self.assertTrue(err.startswith("ingest: "))
        self.assertIn("damaged", err)
        self.assertIn(self.checkpoint, err)
        self.assertEqual(self.saved(), "garbage")

    def test_a_source_shorter_than_the_position_is_an_error_before_anything_is_written(self):
        os.makedirs(os.path.dirname(self.checkpoint))
        self.write(os.path.join("state", "cp.json"), '{"position": 5}\n')
        pipeline, sink = self.pipeline([rec("a"), rec("b"), rec("c")])
        with self.assertRaises(IngestError) as caught:
            pipeline.run()
        self.assertIn("past the end", str(caught.exception))
        self.assertEqual(sink.calls, 0)
        self.assertEqual(self.saved(), '{"position": 5}\n')
        source = self.write("in.jsonl", line_of("a"))
        config = self.write("ingest.ini", f"[source]\nkind = file\npath = {source}\n[pipeline]\ncheckpoint_path = {self.checkpoint}\n")
        code, out, err = self.run_cli(["run", "--config", config])
        self.assertEqual((code, out), (1, ""))
        self.assertIn("past the end", err)

    def test_the_records_passed_over_are_not_validated_counted_or_transformed(self):
        os.makedirs(os.path.dirname(self.checkpoint))
        self.write(os.path.join("state", "cp.json"), '{"position": 2}\n')
        for policy in ("skip", "stop"):
            pipeline, sink = self.pipeline([bad("a"), bad("b"), rec("c")], on_error=policy)
            self.assertEqual(pipeline.run(), {"batches": 1, "read": 1, "resumed": 2, "written": 1})
            self.assertEqual(sink.ids, ["c"])
            self.assertEqual(pipeline.errors, [])
            self.write(os.path.join("state", "cp.json"), '{"position": 2}\n')

    def test_dedupe_remembers_only_the_records_of_this_run(self):
        os.makedirs(os.path.dirname(self.checkpoint))
        self.write(os.path.join("state", "cp.json"), '{"position": 1}\n')
        pipeline, sink = self.pipeline([rec("a", user="u"), rec("b", user="u"), rec("c", user="u")], dedupe_key="user")
        pipeline.run()
        self.assertEqual(sink.ids, ["b"])

    def test_every_kind_of_source_passes_over_records_not_lines(self):
        os.makedirs(os.path.dirname(self.checkpoint))
        jsonl = self.write("in.jsonl", line_of("a") + "\n   \n" + line_of("b") + "\n" + line_of("c"))
        csv_file = self.write("in.csv", "id,at,kind\r\na,2026-01-01T00:00:00Z,click\r\nb,2026-01-01T00:00:00Z,click\r\nc,2026-01-01T00:00:00Z,click\r\n")
        calls = []

        def fetch(url, timeout):
            calls.append(url)
            return json.dumps([rec("a"), rec("b"), rec("c")])

        sources = {
            "jsonl": f"kind = file\npath = {jsonl}\nformat = jsonl\n",
            "csv": f"kind = file\npath = {csv_file}\nformat = csv\n",
            "http": "kind = http\nurl = http://feed.test/all\n",
        }
        for name, source in sources.items():
            self.write(os.path.join("state", "cp.json"), '{"position": 2}\n')
            settings = f"[source]\n{source}[pipeline]\ncheckpoint_path = {self.checkpoint}\n[sink]\nkind = jsonl\npath = {self.path(name + '.out')}\n"
            counters = build(load(settings, {}), fetch=fetch, env={}).run()
            self.assertEqual(counters, {"batches": 1, "read": 1, "resumed": 2, "written": 1})
            with open(self.path(name + ".out"), encoding="utf-8") as handle:
                self.assertEqual([json.loads(text)["id"] for text in handle.read().splitlines()], ["c"])
            self.assertEqual(self.saved(), '{"position": 3}\n')
        self.assertEqual(calls, ["http://feed.test/all"])

    # settings and the command line

    def test_the_setting_is_read_like_every_other_setting(self):
        self.assertEqual(load("", {}).get("pipeline", "checkpoint_path"), "")
        config = load("[pipeline]\ncheckpoint_path = ${STATE:-var}/cp.json\n", {})
        self.assertEqual(config.get("pipeline", "checkpoint_path"), "var/cp.json")
        config = load("[pipeline]\ncheckpoint_path = a.json\n", {"INGEST_PIPELINE_CHECKPOINT_PATH": "b.json"})
        self.assertEqual(config.get("pipeline", "checkpoint_path"), "b.json")
        self.assertEqual(build(config, records=[]).checkpoint_path, "b.json")
        self.assertEqual(build(load("", {}), records=[]).checkpoint_path, "")
        code, out, _ = self.run_cli(["check-config", "--config", self.write("ingest.ini", "[pipeline]\ncheckpoint_path = c.json\n")])
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out)["pipeline"]["checkpoint_path"], "c.json")

    def test_the_flag_wins_over_the_settings_and_the_environment_and_empty_turns_it_off(self):
        source = self.write("in.jsonl", line_of("a") + line_of("b"))
        from_file, from_env, from_flag = self.path("file.cp"), self.path("env.cp"), self.path("flag.cp")
        config = self.write("ingest.ini", f"[source]\nkind = file\npath = {source}\n[pipeline]\ncheckpoint_path = {from_file}\n")
        env = {"INGEST_PIPELINE_CHECKPOINT_PATH": from_env}
        code, out, _ = self.run_cli(["run", "--config", config, "--checkpoint", from_flag], env=env)
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out), {"batches": 1, "read": 2, "resumed": 0, "written": 2})
        self.assertEqual((os.path.exists(from_file), os.path.exists(from_env), os.path.exists(from_flag)), (False, False, True))
        code, out, _ = self.run_cli(["run", "--config", config], env=env)
        self.assertEqual(json.loads(out), {"batches": 1, "read": 2, "resumed": 0, "written": 2})
        self.assertEqual((os.path.exists(from_file), os.path.exists(from_env)), (False, True))
        code, out, _ = self.run_cli(["run", "--config", config, "--checkpoint", ""], env=env)
        self.assertEqual(json.loads(out), {"batches": 1, "read": 2, "written": 2})

    def test_a_continued_run_on_the_command_line_ends_with_exit_code_zero_and_its_own_counters(self):
        source = self.write("in.jsonl", line_of("a") + line_of("b") + line_of("c"))
        config = self.write("ingest.ini", f"[source]\nkind = file\npath = {source}\n[pipeline]\ncheckpoint_path = {self.checkpoint}\n")
        self.run_cli(["run", "--config", config, "--batch-size", "2"])
        self.write("in.jsonl", line_of("a") + line_of("b") + line_of("c") + line_of("d") + bad_line("e"))
        code, out, _ = self.run_cli(["run", "--config", config, "--batch-size", "1"])
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out), {"batches": 1, "invalid": 1, "read": 2, "resumed": 3, "written": 1})
        self.assertEqual(self.saved(), '{"position": 5}\n')

    def test_the_documents_describe_the_new_setting_and_the_flag(self):
        root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        with open(os.path.join(root, "docs", "config.md"), encoding="utf-8") as handle:
            config_doc = handle.read()
        self.assertIn("checkpoint_path", config_doc)
        self.assertIn("--checkpoint", config_doc)
        with open(os.path.join(root, "ingest.sample.ini"), encoding="utf-8") as handle:
            sample = handle.read()
        self.assertIn("checkpoint_path", sample)
        self.assertEqual(load(sample, {}).get("pipeline", "checkpoint_path"), "")


def line_of(id):
    return json.dumps(rec(id)) + "\n"


def bad_line(id):
    return json.dumps(bad(id)) + "\n"


if __name__ == "__main__":
    unittest.main()
