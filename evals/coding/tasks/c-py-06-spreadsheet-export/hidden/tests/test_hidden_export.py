import io
import json
import os
import shutil
import tempfile
import unittest

from ingest.cli import main
from ingest.errors import SourceError
from ingest.sinks import JsonlSink
from ingest.sources import FileSource
from ingest.records import Record


class HiddenReadTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir)

    def write(self, name, text, newline=""):
        path = os.path.join(self.dir, name)
        with open(path, "w", encoding="utf-8", newline=newline) as handle:
            handle.write(text)
        return path

    def rows(self, text, fmt="csv"):
        path = self.write("in." + fmt, text)
        return list(FileSource(path, fmt, attempts=1))

    def test_a_byte_order_mark_is_not_part_of_the_first_name(self):
        records = self.rows("\ufeffid,at,kind\nx,2026-01-01T00:00:00Z,click\n")
        self.assertEqual([r.id for r in records], ["x"])

    def test_a_jsonl_file_may_start_with_one_too(self):
        line = json.dumps({"id": "j1", "at": "2026-01-01T00:00:00Z", "kind": "click"})
        records = self.rows("\ufeff" + line + "\n\n" + line.replace("j1", "j2") + "\n", "jsonl")
        self.assertEqual([r.id for r in records], ["j1", "j2"])

    def test_header_names_ignore_case_and_spaces(self):
        records = self.rows("  ID ,KIND,At ,aMOUNT\nx,click,2026-01-01T00:00:00Z,3\n")
        self.assertEqual((records[0].id, records[0].kind, records[0].at, records[0].amount), ("x", "click", "2026-01-01T00:00:00Z", 3.0))

    def test_other_columns_become_attributes_with_folded_names(self):
        records = self.rows("id,at,kind,Note , Plan\nx,2026-01-01T00:00:00Z,click,hello,PRO\n")
        self.assertEqual(records[0].attrs, {"note": "hello", "plan": "PRO"})

    def test_quotes_commas_and_line_breaks_in_fields(self):
        text = 'id,at,kind,note\r\nx,2026-01-01T00:00:00Z,click,"a, ""b""\r\nsecond line"\r\ny,2026-01-01T00:00:00Z,click,plain\r\n'
        records = self.rows(text)
        self.assertEqual([r.attrs["note"] for r in records], ['a, "b"\nsecond line', "plain"])
        self.assertEqual([r.id for r in records], ["x", "y"])

    def test_rows_with_nothing_in_them_are_skipped(self):
        text = "id,at,kind,amount\nx,2026-01-01T00:00:00Z,click,1\n,,,\n\n ,  , ,\ny,2026-01-02T00:00:00Z,view,2\n,,,,,\n"
        self.assertEqual([r.id for r in self.rows(text)], ["x", "y"])

    def test_a_row_with_some_cells_is_still_checked(self):
        with self.assertRaises(Exception) as caught:
            self.rows("id,at,kind\n,2026-01-01T00:00:00Z,click\n")
        self.assertEqual(str(caught.exception), "the field id is required")

    def test_a_missing_file_is_still_a_source_error(self):
        with self.assertRaises(SourceError):
            list(FileSource(os.path.join(self.dir, "nope.csv"), "csv", attempts=1))

    def test_a_whole_run_counts_what_is_a_record(self):
        source = self.write("export.csv", "\ufeffID,Kind,At,Amount\r\nevt-1,Click,2026-01-01T00:00:00Z,1\r\n,,,\r\nevt-2,view,2026-01-02T00:00:00Z,2\r\n,,,\r\n")
        sink = os.path.join(self.dir, "out.jsonl")
        config = self.write("ingest.ini", f"[source]\nkind = file\npath = {source}\nformat = csv\n[sink]\nkind = jsonl\npath = {sink}\n", newline=None)
        out = io.StringIO()
        self.assertEqual(main(["run", "--config", config], env={}, out=out), 0)
        self.assertEqual(json.loads(out.getvalue()), {"batches": 1, "read": 2, "written": 2})


class HiddenWriteTests(unittest.TestCase):
    def test_characters_are_written_as_they_are(self):
        directory = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, directory)
        path = os.path.join(directory, "out.jsonl")
        sink = JsonlSink(path, env={})
        sink.write([Record("b", "2026-01-01T00:00:00Z", "view", 2.5, {"name": "Zoë ☃ 日本"}), Record("a", "2026-01-01T00:00:00Z", "click")])
        with open(path, "rb") as handle:
            raw = handle.read()
        text = raw.decode("utf-8")
        self.assertIn("Zoë ☃ 日本", text)
        self.assertNotIn("\\u", text)
        lines = text.splitlines()
        self.assertEqual(len(lines), 2)
        self.assertEqual(lines[0], '{"amount": 2.5, "at": "2026-01-01T00:00:00Z", "attrs": {"name": "Zoë ☃ 日本"}, "id": "b", "kind": "view"}')
        self.assertEqual(list(json.loads(lines[1])), ["amount", "at", "id", "kind"])

    def test_a_quote_or_a_line_break_in_a_value_is_still_escaped(self):
        directory = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, directory)
        path = os.path.join(directory, "out.jsonl")
        JsonlSink(path, env={}).write([Record("a", "2026-01-01T00:00:00Z", "click", 0.0, {"n": 'say "hi"\nbye'})])
        with open(path, encoding="utf-8") as handle:
            lines = handle.read().splitlines()
        self.assertEqual(len(lines), 1)
        self.assertEqual(json.loads(lines[0])["attrs"]["n"], 'say "hi"\nbye')


if __name__ == "__main__":
    unittest.main()
