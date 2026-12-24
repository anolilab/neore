import io
import json
import os
import shutil
import tempfile
import unittest

from ingest.cli import main
from ingest.errors import IngestError, SinkError, SourceError
from ingest.records import Record
from ingest.schedule import wait_until_ready
from ingest.sinks import JsonlSink
from ingest.sources import FileSource, HttpSource

ITEM = {"id": "a", "at": "2026-01-01T00:00:00Z", "kind": "click"}


class HiddenRetryTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir)

    def test_file_source_waits_between_attempts_and_gives_up(self):
        sleeps = []
        source = FileSource(os.path.join(self.dir, "missing.jsonl"), attempts=4, delay=0.25, sleep=sleeps.append)
        with self.assertRaises(SourceError) as caught:
            list(source)
        self.assertIn("gave up after 4 attempts", str(caught.exception))
        self.assertEqual(sleeps, [0.25, 0.5, 1.0])

    def test_file_source_retries_only_os_errors(self):
        path = os.path.join(self.dir, "bad.jsonl")
        with open(path, "wb") as handle:
            handle.write(b"\xff\xfe not utf-8\n")
        sleeps = []
        with self.assertRaises(UnicodeDecodeError):
            list(FileSource(path, attempts=3, delay=0.5, sleep=sleeps.append))
        self.assertEqual(sleeps, [])

    def test_file_source_reads_after_a_late_file_appears(self):
        path = os.path.join(self.dir, "late.jsonl")

        def make_it_appear(seconds):
            with open(path, "w", encoding="utf-8") as handle:
                handle.write(json.dumps(ITEM) + "\n")

        records = list(FileSource(path, attempts=3, delay=0.1, sleep=make_it_appear))
        self.assertEqual([r.id for r in records], ["a"])

    def test_http_source_retries_every_kind_of_error(self):
        calls = []

        def fetch(url, timeout):
            calls.append(url)
            if len(calls) == 1:
                raise ValueError("odd")
            if len(calls) == 2:
                raise OSError("reset")
            return json.dumps([ITEM])

        sleeps = []
        source = HttpSource("http://feed.test/x", fetch, attempts=3, delay=0.2, env={}, sleep=sleeps.append)
        self.assertEqual([r.id for r in source], ["a"])
        self.assertEqual(sleeps, [0.2, 0.4])

    def test_http_source_gives_up_with_the_address_in_the_message(self):
        def fetch(url, timeout):
            raise RuntimeError("boom")

        source = HttpSource("http://feed.test/y", fetch, attempts=3, env={}, sleep=lambda s: None)
        with self.assertRaises(SourceError) as caught:
            list(source)
        self.assertEqual(str(caught.exception), "http://feed.test/y: gave up after 3 attempts: boom")

    def test_jsonl_sink_retries_os_errors_only(self):
        blocker = os.path.join(self.dir, "file")
        open(blocker, "w").close()
        sleeps = []
        sink = JsonlSink(os.path.join(blocker, "x.jsonl"), attempts=3, delay=1.0, env={}, sleep=sleeps.append)
        with self.assertRaises(SinkError) as caught:
            sink.write([Record("a", "t", "k", 1.0, {})])
        self.assertIn("gave up after 3 attempts", str(caught.exception))
        self.assertEqual(sleeps, [1.0, 2.0])

    def test_wait_until_ready(self):
        sleeps = []
        calls = []

        def probe():
            calls.append(1)
            if len(calls) < 3:
                raise KeyError("not yet")
            return "up"

        self.assertEqual(wait_until_ready(probe, attempts=5, delay=0.1, sleep=sleeps.append), "up")
        self.assertEqual(sleeps, [0.1, 0.2])
        with self.assertRaises(IngestError) as caught:
            wait_until_ready(lambda: 1 / 0, attempts=3, sleep=lambda s: None)
        self.assertEqual(str(caught.exception), "not ready after 3 attempts")

    def test_a_probe_that_works_the_first_time_never_sleeps(self):
        sleeps = []
        self.assertEqual(wait_until_ready(lambda: 42, attempts=3, delay=5, sleep=sleeps.append), 42)
        self.assertEqual(sleeps, [])

    def test_zero_attempts_is_refused(self):
        with self.assertRaises(ValueError) as caught:
            wait_until_ready(lambda: 1, attempts=0)
        self.assertEqual(str(caught.exception), "attempts must be at least 1")

    def test_the_probe_command_still_waits(self):
        calls = []

        def fetch(url, timeout):
            calls.append(url)
            if len(calls) < 3:
                raise OSError("down")
            return "ok"

        out = io.StringIO()
        self.assertEqual(main(["probe", "http://x/h", "--attempts", "3"], fetch=fetch, out=out), 0)
        self.assertEqual((out.getvalue().strip(), len(calls)), ("ready", 3))


if __name__ == "__main__":
    unittest.main()
