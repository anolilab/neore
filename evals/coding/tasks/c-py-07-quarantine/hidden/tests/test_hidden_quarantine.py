import io
import json
import os
import shutil
import tempfile
import unittest

from ingest.cli import main
from ingest.config import load
from ingest.errors import ConfigError, IngestError, SourceError, ValidationError
from ingest.pipeline import build

GOOD = {"id": "g1", "at": "2026-01-01T00:00:00Z", "kind": "click", "amount": 2}


class HiddenQuarantineTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir)
        self.held = os.path.join(self.dir, "held", "q.jsonl")

    def path(self, name):
        return os.path.join(self.dir, name)

    def write(self, name, text):
        with open(self.path(name), "w", encoding="utf-8", newline="") as handle:
            handle.write(text)
        return self.path(name)

    def settings(self, source="[source]\nkind = list\n", policy="quarantine", extra="", held=None):
        held = self.held if held is None else held
        return f"{source}[pipeline]\non_error = {policy}\nquarantine_path = {held}\n{extra}[retry]\nattempts = 1\ndelay = 0s\n"

    def run_pipeline(self, text, records=None, fetch=None, env=None):
        config = load(text, {} if env is None else env)
        return build(config, fetch=fetch, records=records, env={} if env is None else env).run()

    def held_lines(self):
        with open(self.held, encoding="utf-8") as handle:
            return [json.loads(line) for line in handle.read().splitlines()]

    def test_a_run_from_the_command_line_prints_the_quarantined_counter(self):
        source = self.write("in.jsonl", json.dumps(GOOD) + "\n" + json.dumps(dict(GOOD, id="g2", at="soon")) + "\n")
        config = self.write("ingest.ini", self.settings(f"[source]\nkind = file\npath = {source}\n"))
        out = io.StringIO()
        self.assertEqual(main(["run", "--config", config], env={}, out=out), 0)
        self.assertEqual(json.loads(out.getvalue()), {"batches": 1, "invalid": 1, "quarantined": 1, "read": 2, "written": 1})

    def test_the_counter_is_there_with_zero_when_nothing_was_rejected(self):
        counters = self.run_pipeline(self.settings(), records=[GOOD])
        self.assertEqual(counters["quarantined"], 0)
        self.assertFalse(os.path.exists(self.held))

    def test_the_other_policies_have_no_such_counter(self):
        for policy in ("skip", "stop"):
            counters = self.run_pipeline(self.settings(policy=policy), records=[GOOD])
            self.assertNotIn("quarantined", counters)

    def test_a_line_has_the_four_keys_in_sorted_order_and_characters_as_they_are(self):
        bad = {"id": "Zoë", "at": "late", "kind": "click", "note": "naïve ✓"}
        self.run_pipeline(self.settings(), records=[GOOD, bad])
        with open(self.held, "rb") as handle:
            raw = handle.read()
        self.assertTrue(raw.endswith(b"\n"))
        text = raw.decode("utf-8")
        self.assertNotIn("\\u", text)
        self.assertIn("Zoë", text)
        entry = json.loads(text)
        self.assertEqual(list(entry), ["error", "field", "id", "record"])
        self.assertEqual(entry["id"], "Zoë")
        self.assertEqual(entry["field"], "at")
        self.assertIn("at is not a UTC timestamp", entry["error"])
        self.assertEqual(entry["record"]["id"], "Zoë")
        self.assertEqual(entry["record"]["attrs"], {"note": "naïve ✓"})

    def test_a_row_that_is_no_record_is_rejected_from_a_list_source(self):
        counters = self.run_pipeline(self.settings(), records=[GOOD, {"at": "2026-01-01T00:00:00Z", "kind": "click"}, dict(GOOD, id="g3")])
        self.assertEqual((counters["read"], counters["invalid"], counters["quarantined"], counters["written"]), (3, 1, 1, 2))
        [entry] = self.held_lines()
        self.assertIsNone(entry["id"])
        self.assertEqual(entry["field"], "id")
        self.assertEqual(entry["error"], "the field id is required")
        self.assertEqual(entry["record"], {"at": "2026-01-01T00:00:00Z", "kind": "click"})

    def test_an_amount_that_is_not_a_number_is_rejected_with_its_field(self):
        self.run_pipeline(self.settings(), records=[dict(GOOD, amount="lots")])
        [entry] = self.held_lines()
        self.assertEqual((entry["id"], entry["field"]), ("g1", "amount"))
        self.assertEqual(entry["record"]["amount"], "lots")

    def test_an_item_that_is_not_an_object_is_rejected_too(self):
        self.run_pipeline(self.settings(), records=[GOOD, ["not", "a", "record"], "text"])
        entries = self.held_lines()
        self.assertEqual([entry["id"] for entry in entries], [None, None])
        self.assertEqual(entries[0]["record"], ["not", "a", "record"])
        self.assertIsNone(entries[0]["field"])

    def test_rows_of_a_jsonl_file_are_rejected_without_ending_the_run(self):
        lines = [json.dumps(GOOD), json.dumps({"id": "", "at": "x", "kind": "k"}), json.dumps(dict(GOOD, id="g2", amount="x")), json.dumps(dict(GOOD, id="g4"))]
        source = self.write("in.jsonl", "\n".join(lines) + "\n")
        counters = self.run_pipeline(self.settings(f"[source]\nkind = file\npath = {source}\n"))
        self.assertEqual((counters["read"], counters["written"], counters["invalid"], counters["quarantined"]), (4, 2, 2, 2))
        self.assertEqual([entry["field"] for entry in self.held_lines()], ["id", "amount"])

    def test_rows_of_a_csv_file_are_rejected_too(self):
        source = self.write("in.csv", "id,at,kind,amount\na,2026-01-01T00:00:00Z,click,1\n,2026-01-01T00:00:00Z,click,2\nc,2026-01-01T00:00:00Z,,3\nd,2026-01-01T00:00:00Z,view,x\n")
        counters = self.run_pipeline(self.settings(f"[source]\nkind = file\npath = {source}\nformat = csv\n"))
        self.assertEqual((counters["read"], counters["written"], counters["quarantined"]), (4, 1, 3))
        self.assertEqual([(entry["id"], entry["field"]) for entry in self.held_lines()], [(None, "id"), ("c", "kind"), ("d", "amount")])

    def test_items_of_an_http_feed_are_rejected_too(self):
        body = json.dumps([GOOD, {"id": "h2", "kind": "click"}, dict(GOOD, id="h3")])
        counters = self.run_pipeline(self.settings("[source]\nkind = http\nurl = http://feed.example/e\n"), fetch=lambda url, timeout: body)
        self.assertEqual((counters["read"], counters["written"], counters["quarantined"]), (3, 2, 1))
        self.assertEqual(self.held_lines()[0]["field"], "at")

    def test_lines_come_in_the_order_of_rejection_and_runs_append(self):
        text = self.settings()
        self.run_pipeline(text, records=[dict(GOOD, id="a", at="x"), {"kind": "k"}, dict(GOOD, id="c", at="y")])
        self.run_pipeline(text, records=[dict(GOOD, id="d", at="z")])
        self.assertEqual([entry["id"] for entry in self.held_lines()], ["a", None, "c", "d"])

    def test_skip_leaves_out_a_row_that_is_no_record_and_counts_it(self):
        counters = self.run_pipeline(self.settings(policy="skip"), records=[GOOD, {"id": "x"}, dict(GOOD, id="g3")])
        self.assertEqual((counters["read"], counters["invalid"], counters["written"]), (3, 1, 2))

    def test_stop_ends_the_run_with_the_validation_error_of_such_a_row(self):
        text = self.settings(policy="stop")
        with self.assertRaises(ValidationError) as caught:
            self.run_pipeline(text, records=[GOOD, {"id": "x"}, dict(GOOD, id="g3")])
        self.assertEqual(caught.exception.field, "at")

    def test_stop_with_the_quarantine_policy_off_writes_no_file(self):
        with self.assertRaises(ValidationError):
            self.run_pipeline(self.settings(policy="stop"), records=[{"id": "x"}])
        self.assertFalse(os.path.exists(self.held))

    def test_quarantine_without_a_path_is_a_settings_error(self):
        with self.assertRaises(ConfigError) as caught:
            load("[pipeline]\non_error = quarantine\n", {})
        self.assertIn("quarantine_path", str(caught.exception))
        config = self.write("ingest.ini", "[pipeline]\non_error = quarantine\n")
        err = io.StringIO()
        import contextlib

        with contextlib.redirect_stderr(err):
            self.assertEqual(main(["run", "--config", config], env={}, out=io.StringIO()), 1)
        self.assertIn("quarantine_path", err.getvalue())

    def test_the_other_policies_do_not_need_the_path(self):
        for policy in ("skip", "stop"):
            load(f"[pipeline]\non_error = {policy}\n", {})
            load(f"[pipeline]\non_error = {policy}\nquarantine_path = somewhere.jsonl\n", {})

    def test_the_policy_names_all_three_values_when_it_is_wrong(self):
        with self.assertRaises(ConfigError) as caught:
            load("[pipeline]\non_error = explode\n", {})
        self.assertIn("skip, stop, quarantine", str(caught.exception))

    def test_the_path_is_read_like_every_other_setting(self):
        text = "[pipeline]\non_error = quarantine\nquarantine_path = ${HOLD_DIR:-fallbackdir}/q.jsonl\n"
        self.assertEqual(load(text, {}).get("pipeline", "quarantine_path"), "fallbackdir/q.jsonl")
        self.assertEqual(load(text, {"HOLD_DIR": "/var/held"}).get("pipeline", "quarantine_path"), "/var/held/q.jsonl")
        over = load("[pipeline]\non_error = quarantine\n", {"INGEST_PIPELINE_QUARANTINE_PATH": "from-env.jsonl"})
        self.assertEqual(over.get("pipeline", "quarantine_path"), "from-env.jsonl")

    def test_the_file_may_not_be_the_sink_or_the_source(self):
        shared = self.path("shared.jsonl")
        with self.assertRaises(ConfigError) as caught:
            build(load(self.settings("[source]\nkind = list\n", held=shared) + f"[sink]\nkind = jsonl\npath = {shared}\n", {}))
        self.assertIn("quarantine_path", str(caught.exception))
        with self.assertRaises(ConfigError) as caught:
            build(load(self.settings(f"[source]\nkind = file\npath = {shared}\n", held=shared), {}))
        self.assertIn("quarantine_path", str(caught.exception))

    def test_a_spelling_of_the_same_path_is_the_same_file(self):
        shared = self.path("shared.jsonl")
        spelled = os.path.join(self.dir, "sub", "..", "shared.jsonl")
        with self.assertRaises(ConfigError):
            build(load(self.settings("[source]\nkind = list\n", held=spelled) + f"[sink]\nkind = jsonl\npath = {shared}\n", {}))

    def test_the_lines_are_on_disk_when_the_run_ends_with_an_error(self):
        sink_dir = self.path("a_folder")
        os.makedirs(sink_dir)
        text = self.settings() + f"[sink]\nkind = jsonl\npath = {sink_dir}\n"
        with self.assertRaises(Exception) as caught:
            self.run_pipeline(text, records=[dict(GOOD, id="a", at="x"), GOOD])
        self.assertNotIsInstance(caught.exception, ValidationError)
        self.assertEqual([entry["id"] for entry in self.held_lines()], ["a"])

    def test_a_line_that_is_not_json_still_ends_the_run(self):
        source = self.write("in.jsonl", json.dumps(GOOD) + "\n{oops\n")
        with self.assertRaises(SourceError):
            self.run_pipeline(self.settings(f"[source]\nkind = file\npath = {source}\n"))

    def test_the_documents_describe_the_new_setting(self):
        root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        with open(os.path.join(root, "docs", "config.md"), encoding="utf-8") as handle:
            config_doc = handle.read()
        self.assertIn("quarantine_path", config_doc)
        self.assertIn("quarantine", config_doc.split("`on_error`", 1)[1].split("\n", 1)[0])
        with open(os.path.join(root, "ingest.sample.ini"), encoding="utf-8") as handle:
            sample = handle.read()
        self.assertIn("quarantine_path", sample)
        load(sample, {})


    def run_cli(self, argv, env=None):
        import contextlib

        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stderr(err):
            code = main(argv, env={} if env is None else env, out=out)
        return code, out.getvalue(), err.getvalue()

    def three_bad_one_good_file(self):
        rows = [dict(GOOD, id=f"b{n}", at="late") for n in range(3)] + [GOOD]
        return self.write("in.jsonl", "".join(json.dumps(row) + "\n" for row in rows))

    def test_the_limit_ends_the_run_when_more_records_were_rejected(self):
        source = self.three_bad_one_good_file()
        text = self.settings(f"[source]\nkind = file\npath = {source}\n", extra="quarantine_limit = 2\n")
        with self.assertRaises(IngestError) as caught:
            self.run_pipeline(text)
        self.assertEqual(str(caught.exception), "too many rejected records: more than 2")
        self.assertEqual([entry["id"] for entry in self.held_lines()], ["b0", "b1", "b2"])

    def test_at_the_limit_the_run_goes_on(self):
        source = self.three_bad_one_good_file()
        text = self.settings(f"[source]\nkind = file\npath = {source}\n", extra="quarantine_limit = 3\n")
        counters = self.run_pipeline(text)
        self.assertEqual((counters["quarantined"], counters["written"]), (3, 1))

    def test_the_command_line_reports_the_limit_with_exit_code_1_and_no_counters(self):
        source = self.three_bad_one_good_file()
        config = self.write("ingest.ini", self.settings(f"[source]\nkind = file\npath = {source}\n", extra="quarantine_limit = 1\n"))
        code, out, err = self.run_cli(["run", "--config", config])
        self.assertEqual(code, 1)
        self.assertEqual(out, "")
        self.assertIn("ingest: too many rejected records: more than 1", err)

    def test_the_limit_is_ignored_by_the_other_policies_and_zero_means_none(self):
        source = self.three_bad_one_good_file()
        for policy, extra in (("skip", "quarantine_limit = 1\n"), ("quarantine", "quarantine_limit = 0\n")):
            counters = self.run_pipeline(self.settings(f"[source]\nkind = file\npath = {source}\n", policy=policy, extra=extra))
            self.assertEqual(counters["invalid"], 3)

    def test_a_limit_that_is_not_a_whole_number_or_is_negative_is_a_settings_error(self):
        for value in ("-1", "many", "1.5"):
            with self.assertRaises(ConfigError) as caught:
                load(f"[pipeline]\non_error = quarantine\nquarantine_path = q.jsonl\nquarantine_limit = {value}\n", {})
            self.assertIn("quarantine_limit", str(caught.exception))
        self.assertEqual(load("[pipeline]\n", {}).get("pipeline", "quarantine_limit"), 0)
        self.assertEqual(load("[pipeline]\n", {"INGEST_PIPELINE_QUARANTINE_LIMIT": "7"}).get("pipeline", "quarantine_limit"), 7)

    def test_the_flag_turns_the_policy_on_and_wins_over_the_settings_and_the_environment(self):
        source = self.write("in.jsonl", json.dumps(dict(GOOD, at="late")) + "\n")
        other = self.path("other.jsonl")
        config = self.write("ingest.ini", f"[source]\nkind = file\npath = {source}\n[pipeline]\non_error = stop\nquarantine_path = {other}\n")
        code, out, _ = self.run_cli(["run", "--config", config, "--quarantine", self.held], env={"INGEST_PIPELINE_QUARANTINE_PATH": self.path("env.jsonl"), "INGEST_PIPELINE_ON_ERROR": "skip"})
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out)["quarantined"], 1)
        self.assertEqual(len(self.held_lines()), 1)
        self.assertFalse(os.path.exists(other))
        self.assertFalse(os.path.exists(self.path("env.jsonl")))

    def test_the_summary_on_the_standard_error_counts_and_names_the_file(self):
        source = self.three_bad_one_good_file()
        config = self.write("ingest.ini", self.settings(f"[source]\nkind = file\npath = {source}\n"))
        code, out, err = self.run_cli(["run", "--config", config])
        self.assertEqual(code, 0)
        self.assertEqual(err, f"ingest: 3 records quarantined in {self.held}\n")
        one = self.write("one.jsonl", json.dumps(dict(GOOD, at="late")) + "\n")
        held_one = self.path("one-held.jsonl")
        config = self.write("one.ini", self.settings(f"[source]\nkind = file\npath = {one}\n", held=held_one))
        self.assertEqual(self.run_cli(["run", "--config", config])[2], f"ingest: 1 record quarantined in {held_one}\n")

    def test_no_summary_when_nothing_was_written_or_for_the_other_policies(self):
        clean = self.write("clean.jsonl", json.dumps(GOOD) + "\n")
        config = self.write("a.ini", self.settings(f"[source]\nkind = file\npath = {clean}\n"))
        self.assertEqual(self.run_cli(["run", "--config", config])[2], "")
        dirty = self.three_bad_one_good_file()
        config = self.write("b.ini", self.settings(f"[source]\nkind = file\npath = {dirty}\n", policy="skip"))
        self.assertEqual(self.run_cli(["run", "--config", config])[2], "")

    def test_extra_cells_of_a_csv_row_are_left_out_of_the_record_and_of_the_line(self):
        source = self.write("in.csv", "id,at,kind\nok,2026-01-01T00:00:00Z,click,surplus,more\n,2026-01-01T00:00:00Z,click,x,y,z\n")
        sink = self.path("out.jsonl")
        text = self.settings(f"[source]\nkind = file\npath = {source}\nformat = csv\n") + f"[sink]\nkind = jsonl\npath = {sink}\n"
        counters = self.run_pipeline(text)
        self.assertEqual((counters["written"], counters["quarantined"]), (1, 1))
        with open(sink, encoding="utf-8") as handle:
            written = json.loads(handle.read())
        self.assertEqual(written, {"amount": 0.0, "at": "2026-01-01T00:00:00Z", "id": "ok", "kind": "click"})
        [entry] = self.held_lines()
        self.assertEqual(entry["record"], {"id": "", "at": "2026-01-01T00:00:00Z", "kind": "click"})

    def test_a_csv_row_with_fewer_cells_than_the_header_is_rejected_for_the_missing_one(self):
        source = self.write("in.csv", "id,at,kind\nshort,2026-01-01T00:00:00Z\n")
        self.run_pipeline(self.settings(f"[source]\nkind = file\npath = {source}\nformat = csv\n"))
        [entry] = self.held_lines()
        self.assertEqual((entry["id"], entry["field"]), ("short", "kind"))

    def test_the_config_document_and_the_sample_name_the_limit_and_the_flag(self):
        root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        with open(os.path.join(root, "docs", "config.md"), encoding="utf-8") as handle:
            config_doc = handle.read()
        self.assertIn("quarantine_limit", config_doc)
        self.assertIn("--quarantine", config_doc)
        with open(os.path.join(root, "ingest.sample.ini"), encoding="utf-8") as handle:
            self.assertIn("quarantine_limit", handle.read())


if __name__ == "__main__":
    unittest.main()
