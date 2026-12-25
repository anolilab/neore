"""A whole run from settings text: an HTTP feed of 120 events (served by a fake), validation, transforms, batching, a file sink, and the settings read back.
Every step is printed; the output is long on purpose."""

import json
import os
import shutil
import tempfile
import unittest

from ingest.config import load
from ingest.metrics import Metrics
from ingest.pipeline import build

SETTINGS = """\
[source]
kind = http
url = ${FEED_URL:-http://localhost:9000/feed}
timeout = 5s

[pipeline]
batch_limit = 25
on_error = skip
dedupe_key = user
fields = user, plan

[sink]
kind = jsonl
path = ${OUT_DIR:-out}/events.jsonl

[retry]
attempts = 2
delay = 10ms
"""


def feed_body():
    events = []
    for number in range(120):
        events.append(
            {
                "id": f"evt-{number:03d}",
                "at": f"2026-02-{(number % 28) + 1:02d}T{number % 24:02d}:00:00Z",
                "kind": ["Click", "View", "Purchase"][number % 3],
                "amount": number * 1.5,
                "user": f"user-{number % 40}",
                "plan": "pro" if number % 5 == 0 else None,
                "noise": "x" * (number % 4),
            }
        )
    events.append({"id": "evt-bad", "at": "not a time", "kind": "click"})
    return json.dumps(events)


class FullRunTests(unittest.TestCase):
    def test_a_feed_through_the_pipeline(self):
        out_dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, out_dir)
        env = {"OUT_DIR": out_dir}
        config = load(SETTINGS, env)
        calls = []

        def fetch(url, timeout):
            calls.append((url, timeout))
            print(f"fetch {url} (timeout {timeout})")
            if len(calls) == 1:
                raise OSError("first call fails")
            return feed_body()

        print("settings:")
        for section, values in sorted(config.as_dict().items()):
            for key, value in sorted(values.items()):
                print(f"  [{section}] {key} = {value!r}")

        pipeline = build(config, fetch=fetch, env=env)
        pipeline.metrics = Metrics()
        print(f"reading from {pipeline.source.url}")
        counters = pipeline.run()
        for name, value in sorted(counters.items()):
            print(f"counter {name}: {value}")
        for id, why in pipeline.errors:
            print(f"rejected {id}: {why}")

        path = os.path.join(out_dir, "events.jsonl")
        with open(path, encoding="utf-8") as handle:
            lines = handle.read().splitlines()
        print(f"{len(lines)} lines written to {path}")
        for line in lines:
            print(line)

        self.assertEqual(counters["read"], 121)
        self.assertEqual(counters["invalid"], 1)
        self.assertEqual(counters["written"], 40)
        self.assertEqual(len(calls), 2)
        self.assertEqual(json.loads(lines[0])["attrs"], {"user": "user-0", "plan": "pro"})
        self.assertEqual(calls[0], ("http://localhost:9000/feed", 5.0), "the address comes from the setting's fallback")


if __name__ == "__main__":
    unittest.main()
