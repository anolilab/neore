import contextlib
import io
import os
import unittest

from ingest.cli import main, make_parser
from ingest.config import ConfigError, SCHEMA, env_name, load
from ingest.errors import ConfigError as ConfigErrorAgain
from ingest.pipeline import Pipeline
from ingest.sinks import MemorySink
from ingest.sources import ListSource

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def read(*parts):
    with open(os.path.join(ROOT, *parts), encoding="utf-8") as handle:
        return handle.read()


class HiddenRenameTests(unittest.TestCase):
    def test_the_new_key_works(self):
        config = load("[pipeline]\nbatch_limit = 12\n")
        self.assertEqual(config.get("pipeline", "batch_limit"), 12)
        self.assertEqual(load("").get("pipeline", "batch_limit"), 50)
        self.assertIn("batch_limit", SCHEMA["pipeline"])
        self.assertNotIn("batch_size", SCHEMA["pipeline"])

    def test_the_old_key_says_where_it_went(self):
        with self.assertRaises(ConfigError) as caught:
            load("[pipeline]\nbatch_size = 5\n")
        self.assertEqual(str(caught.exception), "unknown key 'batch_size' in [pipeline] (renamed to 'batch_limit')")
        self.assertIs(ConfigError, ConfigErrorAgain)

    def test_other_unknown_keys_keep_their_message(self):
        with self.assertRaises(ConfigError) as caught:
            load("[pipeline]\nbatchsize = 5\n")
        self.assertEqual(str(caught.exception), "unknown key 'batchsize' in [pipeline]")

    def test_environment(self):
        self.assertEqual(env_name("pipeline", "batch_limit"), "INGEST_PIPELINE_BATCH_LIMIT")
        self.assertEqual(load("", {"INGEST_PIPELINE_BATCH_LIMIT": "9"}).get("pipeline", "batch_limit"), 9)
        self.assertEqual(load("", {"INGEST_PIPELINE_BATCH_SIZE": "9"}).get("pipeline", "batch_limit"), 50)

    def test_the_command_line(self):
        args = make_parser().parse_args(["run", "--config", "c.ini", "--batch-limit", "3"])
        self.assertEqual(args.batch_limit, 3)
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as caught:
            make_parser().parse_args(["run", "--config", "c.ini", "--batch-size", "3"])
        self.assertEqual(caught.exception.code, 2)
        help_text = io.StringIO()
        with contextlib.redirect_stdout(help_text), self.assertRaises(SystemExit):
            main(["run", "--help"])
        self.assertIn("--batch-limit", help_text.getvalue())
        self.assertNotIn("batch_size", help_text.getvalue())
        self.assertNotIn("--batch-size", help_text.getvalue())

    def test_the_pipeline_error_names_the_new_key(self):
        with self.assertRaises(ConfigError) as caught:
            Pipeline(ListSource([]), MemorySink(), batch_limit=0)
        self.assertEqual(str(caught.exception), "batch_limit must be at least 1")

    def test_the_documentation_and_the_sample_follow(self):
        docs = read("docs", "config.md")
        for stale in ("batch_size", "BATCH_SIZE", "--batch-size"):
            self.assertNotIn(stale, docs)
        for fresh in ("`batch_limit`", "INGEST_PIPELINE_BATCH_LIMIT", "`ingest run --batch-limit N` overrides `batch_limit`"):
            self.assertIn(fresh, docs)
        sample = read("ingest.sample.ini")
        self.assertIn("batch_limit = 50", sample)
        self.assertNotIn("batch_size", sample)
        self.assertEqual(load(sample, {}).get("pipeline", "batch_limit"), 50)
        self.assertNotIn("batch_size", read("ingest", "cli.py"))
        self.assertNotIn("batch_size", read("README.md"))


if __name__ == "__main__":
    unittest.main()
