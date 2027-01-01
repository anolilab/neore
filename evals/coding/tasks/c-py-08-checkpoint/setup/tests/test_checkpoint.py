import io
import json
import os
import shutil
import tempfile
import unittest

from ingest.cli import main


def line(id):
    return json.dumps({"id": id, "at": "2026-01-01T00:00:00Z", "kind": "click"}) + "\n"


class CheckpointTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir)

    def test_a_second_run_goes_on_after_the_records_of_the_first(self):
        source = os.path.join(self.dir, "in.jsonl")
        sink = os.path.join(self.dir, "out.jsonl")
        checkpoint = os.path.join(self.dir, "state", "ingest.checkpoint")
        config = os.path.join(self.dir, "ingest.ini")
        with open(config, "w", encoding="utf-8") as handle:
            handle.write(
                f"[source]\nkind = file\npath = {source}\n[pipeline]\nbatch_size = 2\ncheckpoint_path = {checkpoint}\n[sink]\nkind = jsonl\npath = {sink}\n"
            )
        with open(source, "w", encoding="utf-8") as handle:
            handle.write("".join(line(f"e{n}") for n in range(5)))
        out = io.StringIO()
        self.assertEqual(main(["run", "--config", config], env={}, out=out), 0)
        self.assertEqual(json.loads(out.getvalue()), {"batches": 3, "read": 5, "resumed": 0, "written": 5})
        with open(checkpoint, encoding="utf-8") as handle:
            self.assertEqual(handle.read(), '{"position": 5}\n')
        with open(source, "a", encoding="utf-8") as handle:
            handle.write("".join(line(f"e{n}") for n in range(5, 8)))
        out = io.StringIO()
        self.assertEqual(main(["run", "--config", config], env={}, out=out), 0)
        self.assertEqual(json.loads(out.getvalue()), {"batches": 2, "read": 3, "resumed": 5, "written": 3})
        with open(sink, encoding="utf-8") as handle:
            self.assertEqual([json.loads(text)["id"] for text in handle.read().splitlines()], [f"e{n}" for n in range(8)])


if __name__ == "__main__":
    unittest.main()
