import unittest
from datetime import datetime, timezone

from ingest.errors import IngestError
from ingest.schedule import DAYS, due, next_due, parse_stamp, wait_until_ready


def at(text):
    return parse_stamp(text)


class ScheduleTests(unittest.TestCase):
    def test_due_after_the_interval(self):
        last = at("2026-03-02T10:00:00Z")  # a Monday
        self.assertFalse(due(last, 900, at("2026-03-02T10:14:59Z")))
        self.assertTrue(due(last, 900, at("2026-03-02T10:15:00Z")))
        self.assertTrue(due(None, 900, at("2026-03-02T10:00:00Z")))

    def test_weekdays_limit_runs(self):
        saturday = at("2026-03-07T12:00:00Z")
        self.assertFalse(due(None, 60, saturday, days=("mon", "tue")))
        self.assertTrue(due(None, 60, saturday, days=tuple(DAYS)))

    def test_next_due_skips_to_an_allowed_day(self):
        friday = at("2026-03-06T23:50:00Z")
        self.assertEqual(next_due(friday, 900, days=("mon", "tue", "wed", "thu", "fri")), at("2026-03-09T00:05:00Z"))
        self.assertEqual(next_due(friday, 900), at("2026-03-07T00:05:00Z"))
        with self.assertRaises(IngestError):
            next_due(friday, 900, days=())

    def test_wait_until_ready(self):
        state = {"calls": 0}

        def probe():
            state["calls"] += 1
            if state["calls"] < 3:
                raise ConnectionError("not yet")
            return "up"

        self.assertEqual(wait_until_ready(probe, attempts=5, sleep=lambda s: None), "up")
        with self.assertRaises(IngestError) as caught:
            wait_until_ready(lambda: 1 / 0, attempts=2, sleep=lambda s: None)
        self.assertIn("not ready after 2 attempts", str(caught.exception))

    def test_stamps_are_utc(self):
        self.assertEqual(at("2026-03-02T10:00:00Z").tzinfo, timezone.utc)
        self.assertEqual(datetime(2026, 3, 2, 10, tzinfo=timezone.utc), at("2026-03-02T10:00:00Z"))


if __name__ == "__main__":
    unittest.main()
