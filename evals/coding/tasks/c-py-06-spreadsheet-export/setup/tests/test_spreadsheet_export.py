import io
import json
import os
import shutil
import tempfile
import unittest

from ingest.cli import main

EXPORT = (
    "\ufeffID, Kind ,At,Amount,Note\r\n"
    "evt-1,Click,2026-01-01T00:00:00Z,1.5,Zoë\r\n"
    "evt-2,VIEW,2026-01-02T00:00:00Z,2,\r\n"
)


class SpreadsheetExportTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir)

    def test_an_export_goes_through_a_run(self):
        source = os.path.join(self.dir, "export.csv")
        sink = os.path.join(self.dir, "out.jsonl")
        with open(source, "w", encoding="utf-8", newline="") as handle:
            handle.write(EXPORT)
        config = os.path.join(self.dir, "ingest.ini")
        with open(config, "w", encoding="utf-8") as handle:
            handle.write(f"[source]\nkind = file\npath = {source}\nformat = csv\n[sink]\nkind = jsonl\npath = {sink}\n")
        out = io.StringIO()
        self.assertEqual(main(["run", "--config", config], env={}, out=out), 0)
        self.assertEqual(json.loads(out.getvalue()), {"batches": 1, "read": 2, "written": 2})
        with open(sink, encoding="utf-8") as handle:
            text = handle.read()
        self.assertIn("Zoë", text)
        self.assertEqual([json.loads(line)["id"] for line in text.splitlines()], ["evt-1", "evt-2"])


if __name__ == "__main__":
    unittest.main()
