import json
import os
import tempfile
import unittest

from ingest.errors import SourceError, ValidationError
from ingest.sources import FileSource, HttpSource, ListSource, expand_url

ITEMS = [{"id": "a", "at": "2026-01-01T00:00:00Z", "kind": "click", "amount": 1}, {"id": "b", "at": "2026-01-02T00:00:00Z", "kind": "view", "extra": "x"}]


def write(text, suffix=".jsonl"):
    handle = tempfile.NamedTemporaryFile("w", suffix=suffix, delete=False, encoding="utf-8")
    handle.write(text)
    handle.close()
    return handle.name


class SourceTests(unittest.TestCase):
    def test_list_source(self):
        self.assertEqual([r.id for r in ListSource(ITEMS)], ["a", "b"])

    def test_jsonl_file(self):
        path = write("\n".join(json.dumps(item) for item in ITEMS) + "\n\n")
        self.addCleanup(os.remove, path)
        records = list(FileSource(path))
        self.assertEqual(records[1].attrs, {"extra": "x"})

    def test_csv_file(self):
        path = write("id,at,kind,amount\na,2026-01-01T00:00:00Z,click,2\n", ".csv")
        self.addCleanup(os.remove, path)
        self.assertEqual(list(FileSource(path, "csv"))[0].amount, 2.0)

    def test_bad_json_names_the_line(self):
        path = write(json.dumps(ITEMS[0]) + "\n{oops\n")
        self.addCleanup(os.remove, path)
        with self.assertRaises(SourceError) as caught:
            list(FileSource(path))
        self.assertIn("line 2", str(caught.exception))

    def test_missing_file_gives_up_after_its_attempts(self):
        sleeps = []
        source = FileSource("/no/such/file.jsonl", attempts=3, delay=0.25, sleep=sleeps.append)
        with self.assertRaises(SourceError) as caught:
            list(source)
        self.assertIn("gave up after 3 attempts", str(caught.exception))

    def test_invalid_record_is_a_validation_error(self):
        with self.assertRaises(ValidationError):
            list(ListSource([{"id": "a"}]))

    def test_http_source_retries_then_reads(self):
        calls = []

        def fetch(url, timeout):
            calls.append((url, timeout))
            if len(calls) < 3:
                raise OSError("connection reset")
            return json.dumps(ITEMS)

        sleeps = []
        source = HttpSource("http://feed.test/items", fetch, timeout=5, attempts=3, delay=0.5, env={}, sleep=sleeps.append)
        self.assertEqual([r.id for r in source], ["a", "b"])
        self.assertEqual(calls, [("http://feed.test/items", 5)] * 3)
        self.assertEqual(sleeps, [0.5, 1.0])

    def test_http_source_errors(self):
        with self.assertRaises(SourceError):
            list(HttpSource("http://x", lambda u, t: "{}", env={}))
        with self.assertRaises(SourceError):
            list(HttpSource("http://x", lambda u, t: "nope", env={}))

    def test_expand_url(self):
        self.assertEqual(expand_url("http://${HOST}/feed", {"HOST": "h"}), "http://h/feed")
        self.assertEqual(expand_url("http://${HOST:-localhost}/feed", {}), "http://localhost/feed")
        with self.assertRaises(SourceError):
            expand_url("http://${HOST}/", {})


if __name__ == "__main__":
    unittest.main()
