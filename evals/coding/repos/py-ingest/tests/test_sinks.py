import json
import os
import shutil
import tempfile
import unittest

from ingest.errors import SinkError
from ingest.records import Record
from ingest.sinks import JsonlSink, MemorySink, expand_path


def rec(id):
    return Record(id, "2026-01-01T00:00:00Z", "click", 1.0, {"n": 1})


class SinkTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir)

    def test_memory_sink_keeps_batches(self):
        sink = MemorySink()
        sink.write([rec("a"), rec("b")])
        sink.write([rec("c")])
        self.assertEqual([len(b) for b in sink.batches], [2, 1])
        self.assertEqual([r.id for r in sink.records], ["a", "b", "c"])

    def test_jsonl_sink_appends(self):
        path = os.path.join(self.dir, "out", "events.jsonl")
        sink = JsonlSink(path, env={})
        sink.write([rec("a")])
        sink.write([rec("b")])
        with open(path, encoding="utf-8") as handle:
            lines = [json.loads(line) for line in handle]
        self.assertEqual([line["id"] for line in lines], ["a", "b"])
        self.assertEqual(sink.written, 2)

    def test_path_is_expanded(self):
        sink = JsonlSink("${OUT:-fallback}/x.jsonl", env={"OUT": self.dir})
        # `expand_path` keeps the separators the pattern wrote; the folder from `env` is the platform's own, so compare them as one path.
        self.assertEqual(os.path.normpath(sink.path), os.path.join(self.dir, "x.jsonl"))
        self.assertEqual(expand_path("${OUT:-fallback}/x", {}), "fallback/x")

    def test_unwritable_path_gives_up(self):
        blocker = os.path.join(self.dir, "file")
        open(blocker, "w").close()
        sink = JsonlSink(os.path.join(blocker, "sub", "x.jsonl"), attempts=2, env={}, sleep=lambda s: None)
        with self.assertRaises(SinkError) as caught:
            sink.write([rec("a")])
        self.assertIn("gave up after 2 attempts", str(caught.exception))

    def test_missing_variable(self):
        with self.assertRaises(SinkError):
            expand_path("${NOPE}/x", {})


if __name__ == "__main__":
    unittest.main()
