import unittest

from ingest.errors import SinkError
from ingest.pipeline import Pipeline
from ingest.sources import ListSource


def item(id):
    return {"id": id, "at": "2026-01-01T00:00:00Z", "kind": "click", "amount": 1}


class FlakySink:
    """Keeps the batches it is given, and raises a SinkError on the writes whose number (counted from 1) is in `fail_on`."""

    def __init__(self, fail_on=()):
        self.fail_on, self.calls, self.batches = set(fail_on), 0, []

    def write(self, batch):
        self.calls += 1
        if self.calls in self.fail_on:
            raise SinkError("the sink is down")
        self.batches.append([record.id for record in batch])

    def close(self):
        pass


class WriteRetryTests(unittest.TestCase):
    def test_a_failed_write_is_repeated_after_a_pause(self):
        sink, pauses = FlakySink(fail_on=[1]), []
        pipeline = Pipeline(ListSource([item("a"), item("b"), item("c")]), sink, batch_limit=2, write_retries=2, write_pause=0.5, sleep=pauses.append)
        counters = pipeline.run()
        self.assertEqual(sink.batches, [["a", "b"], ["c"]])
        self.assertEqual(pauses, [0.5])
        self.assertEqual(counters["retries"], 1)


if __name__ == "__main__":
    unittest.main()
