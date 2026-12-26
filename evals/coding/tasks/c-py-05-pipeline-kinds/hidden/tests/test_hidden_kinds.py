import io
import json
import os
import re
import shutil
import tempfile
import unittest

from ingest.cli import main
from ingest.config import SCHEMA, ConfigError, load
from ingest.errors import ValidationError
from ingest.pipeline import Pipeline, build
from ingest.sinks import MemorySink
from ingest.sources import ListSource

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def item(id, kind="click", **extra):
    data = {"id": id, "at": "2026-01-01T00:00:00Z", "kind": kind, "amount": 1}
    data.update(extra)
    return data


class HiddenKindsTests(unittest.TestCase):
    def test_kinds_ignore_case_and_spaces_on_both_sides(self):
        config = load("[pipeline]\nkinds = Click, VIEW\n")
        sink = MemorySink()
        pipeline = build(config, records=[item("a", kind=" click"), item("b", kind="View"), item("c", kind="VIEW "), item("d", kind="purchase")])
        pipeline.sink = sink
        counters = pipeline.run()
        self.assertEqual((counters["written"], counters["invalid"]), (3, 1))
        self.assertEqual([record.kind for record in sink.records], ["click", "view", "view"])

    def test_a_pipeline_made_by_hand_follows_the_same_rule(self):
        sink = MemorySink()
        Pipeline(ListSource([item("a", kind="Click"), item("b", kind="view")]), sink, kinds=("CLICK ",)).run()
        self.assertEqual([record.id for record in sink.records], ["a"])

    def test_the_messages_keep_their_words(self):
        pipeline = build(load("[pipeline]\nkinds = View, Click\nrequired = user\non_error = skip\n"), records=[item("a", kind="Purchase", user="u"), item("b", user="")])
        pipeline.run()
        self.assertEqual(pipeline.errors, [("a", "kind 'Purchase' is not one of click, view"), ("b", "the attribute user is required")])

    def test_stop_ends_the_run_with_the_error(self):
        pipeline = build(load("[pipeline]\nkinds = click\non_error = stop\n"), records=[item("a"), item("b", kind="view")])
        with self.assertRaises(ValidationError) as caught:
            pipeline.run()
        self.assertEqual(str(caught.exception), "kind 'view' is not one of click")

    def test_required_comes_from_the_settings_and_the_environment(self):
        config = load("[pipeline]\nrequired = user\n", {"INGEST_PIPELINE_REQUIRED": "user, plan"})
        self.assertEqual(config.get("pipeline", "required"), ["user", "plan"])
        pipeline = build(config, records=[item("a", user="u", plan="pro"), item("b", user="u")])
        counters = pipeline.run()
        self.assertEqual((counters["written"], counters["invalid"]), (1, 1))

    def test_a_list_setting_may_quote_items(self):
        self.assertEqual(load('[pipeline]\nkinds = "a, b", c\n').get("pipeline", "kinds"), ["a, b", "c"])

    def test_the_other_defaults_are_unchanged(self):
        values = load("").as_dict()["pipeline"]
        self.assertEqual(values, {"batch_size": 50, "on_error": "skip", "dedupe_key": "", "fields": [], "kinds": [], "required": []})


class HiddenCommandLineTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir)
        self.source = os.path.join(self.dir, "in.jsonl")
        rows = [item("a", user="u1"), item("b", kind="View", user="u2"), item("c", kind="purchase"), item("d", user="u3")]
        with open(self.source, "w", encoding="utf-8") as handle:
            handle.write("".join(json.dumps(row) + "\n" for row in rows))

    def config(self, pipeline=""):
        path = os.path.join(self.dir, "ingest.ini")
        with open(path, "w", encoding="utf-8") as handle:
            handle.write(f"[source]\nkind = file\npath = {self.source}\n[pipeline]\n{pipeline}")
        return path

    def run_cli(self, argv, env=None):
        out = io.StringIO()
        code = main(argv, env={} if env is None else env, out=out)
        return code, out.getvalue()

    def test_the_settings_apply_to_a_run(self):
        code, text = self.run_cli(["run", "--config", self.config("kinds = click, view\n")])
        self.assertEqual((code, json.loads(text)), (0, {"batches": 1, "invalid": 1, "read": 4, "written": 3}))

    def test_an_option_replaces_the_setting_for_the_run(self):
        path = self.config("kinds = click\n")
        self.assertEqual(json.loads(self.run_cli(["run", "--config", path])[1])["written"], 2)
        self.assertEqual(json.loads(self.run_cli(["run", "--config", path, "--kinds", "view"])[1])["written"], 1)
        self.assertEqual(json.loads(self.run_cli(["run", "--config", path, "--kinds", "Click, VIEW"])[1])["written"], 3)

    def test_an_empty_option_allows_every_kind(self):
        code, text = self.run_cli(["run", "--config", self.config("kinds = click\n"), "--kinds", ""])
        self.assertEqual((code, json.loads(text)["written"]), (0, 4))

    def test_the_required_option(self):
        path = self.config("required = id\n")
        self.assertEqual(json.loads(self.run_cli(["run", "--config", path, "--required", "user"])[1])["written"], 3)
        self.assertEqual(json.loads(self.run_cli(["run", "--config", path])[1])["written"], 4)
        self.assertEqual(json.loads(self.run_cli(["run", "--config", path, "--required", ""])[1])["written"], 4)

    def test_options_and_batch_size_work_together(self):
        code, text = self.run_cli(["run", "--config", self.config(), "--kinds", "click", "--batch-size", "1"])
        self.assertEqual((code, json.loads(text)["batches"]), (0, 2))

    def test_check_config_prints_both(self):
        code, text = self.run_cli(["check-config", "--config", self.config("kinds = click, view\nrequired = user\n")])
        printed = json.loads(text)["pipeline"]
        self.assertEqual((code, printed["kinds"], printed["required"]), (0, ["click", "view"], ["user"]))

    def test_the_environment_reaches_a_run(self):
        code, text = self.run_cli(["run", "--config", self.config()], env={"INGEST_PIPELINE_KINDS": "purchase"})
        self.assertEqual((code, json.loads(text)["written"]), (0, 1))


class HiddenFilesInStepTests(unittest.TestCase):
    def test_config_md_has_a_row_for_every_key(self):
        with open(os.path.join(ROOT, "docs", "config.md"), encoding="utf-8") as handle:
            text = handle.read()
        for section, keys in SCHEMA.items():
            for key in keys:
                self.assertRegex(text, rf"(?m)^\|\s*`{section}`\s*\|\s*`{key}`\s*\|", f"docs/config.md has no row for [{section}] {key}")

    def test_the_sample_settings_file_shows_the_new_keys_and_loads(self):
        with open(os.path.join(ROOT, "ingest.sample.ini"), encoding="utf-8") as handle:
            text = handle.read()
        for key in ("kinds", "required"):
            self.assertRegex(text, rf"(?m)^{key} ?=", f"ingest.sample.ini does not show {key}")
        config = load(text, {"DATA_DIR": "d", "OUT_DIR": "o"})
        self.assertEqual((config.get("pipeline", "kinds"), config.get("pipeline", "required")), ([], []))

    def test_a_bad_setting_still_names_the_place(self):
        with self.assertRaises(ConfigError) as caught:
            load("[pipeline]\nkind = click\n")
        self.assertIn("unknown key 'kind' in [pipeline]", str(caught.exception))


if __name__ == "__main__":
    unittest.main()
