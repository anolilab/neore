import io
import json
import os
import shutil
import tempfile
import unittest

from ingest.cli import main


class CliTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir)

    def config(self, text):
        path = os.path.join(self.dir, "ingest.ini")
        with open(path, "w", encoding="utf-8") as handle:
            handle.write(text)
        return path

    def run_cli(self, argv, **kwargs):
        out = io.StringIO()
        code = main(argv, out=out, **kwargs)
        return code, out.getvalue()

    def test_run_a_file_pipeline(self):
        source = os.path.join(self.dir, "in.jsonl")
        with open(source, "w", encoding="utf-8") as handle:
            for i in range(5):
                handle.write(json.dumps({"id": f"e{i}", "at": "2026-01-01T00:00:00Z", "kind": "click"}) + "\n")
        sink = os.path.join(self.dir, "out.jsonl")
        path = self.config(f"[source]\nkind = file\npath = {source}\n[sink]\nkind = jsonl\npath = {sink}\n[pipeline]\nbatch_limit = 2\n")
        code, text = self.run_cli(["run", "--config", path], env={})
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(text), {"batches": 3, "read": 5, "written": 5})
        self.assertEqual(len(open(sink, encoding="utf-8").read().splitlines()), 5)

    def test_batch_limit_flag_overrides_the_setting(self):
        source = os.path.join(self.dir, "in.jsonl")
        with open(source, "w", encoding="utf-8") as handle:
            for i in range(4):
                handle.write(json.dumps({"id": f"e{i}", "at": "2026-01-01T00:00:00Z", "kind": "click"}) + "\n")
        path = self.config(f"[source]\nkind = file\npath = {source}\n[pipeline]\nbatch_limit = 4\n")
        code, text = self.run_cli(["run", "--config", path, "--batch-limit", "1"], env={})
        self.assertEqual(json.loads(text)["batches"], 4)

    def test_check_config_prints_the_settings(self):
        path = self.config("[pipeline]\nbatch_limit = 9\n")
        code, text = self.run_cli(["check-config", "--config", path], env={})
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(text)["pipeline"]["batch_limit"], 9)

    def test_errors_exit_one(self):
        path = self.config("[pipeline]\nbogus = 1\n")
        self.assertEqual(self.run_cli(["check-config", "--config", path], env={})[0], 1)

    def test_probe_waits_for_the_fetch(self):
        calls = []

        def fetch(url, timeout):
            calls.append(url)
            if len(calls) < 2:
                raise OSError("down")
            return "ok"

        code, text = self.run_cli(["probe", "http://x/health", "--attempts", "3"], fetch=fetch)
        self.assertEqual((code, text.strip(), len(calls)), (0, "ready", 2))


if __name__ == "__main__":
    unittest.main()
