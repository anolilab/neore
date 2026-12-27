import io
import json
import os
import shutil
import tempfile
import unittest

from ingest.cli import main


class QuarantineTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir)

    def test_a_record_that_fails_validation_goes_to_the_quarantine_file(self):
        source = os.path.join(self.dir, "in.jsonl")
        with open(source, "w", encoding="utf-8") as handle:
            handle.write(json.dumps({"id": "a", "at": "2026-01-01T00:00:00Z", "kind": "click"}) + "\n")
            handle.write(json.dumps({"id": "b", "at": "yesterday", "kind": "click"}) + "\n")
        sink = os.path.join(self.dir, "out.jsonl")
        held = os.path.join(self.dir, "held.jsonl")
        config = os.path.join(self.dir, "ingest.ini")
        with open(config, "w", encoding="utf-8") as handle:
            handle.write(
                f"[source]\nkind = file\npath = {source}\n[pipeline]\non_error = quarantine\nquarantine_path = {held}\n[sink]\nkind = jsonl\npath = {sink}\n"
            )
        out = io.StringIO()
        self.assertEqual(main(["run", "--config", config], env={}, out=out), 0)
        with open(held, encoding="utf-8") as handle:
            lines = [json.loads(line) for line in handle.read().splitlines()]
        self.assertEqual([line["id"] for line in lines], ["b"])
        self.assertIn("at is not a UTC timestamp", lines[0]["error"])
        self.assertEqual(json.loads(out.getvalue())["quarantined"], 1)


if __name__ == "__main__":
    unittest.main()
