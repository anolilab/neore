"""Counters and stage timers of a run."""

import time
from contextlib import contextmanager


class Metrics:
    """Named counters, and per-stage timing: `with metrics.time("validate"): ...` records how long the block took.

    `snapshot()` returns `{"counters": {name: n}, "timings": {name: {"count": n, "total": seconds, "max": seconds}}}`.
    The clock is injectable (`Metrics(clock=...)`) so tests can control time.
    """

    def __init__(self, clock=time.monotonic):
        self._clock = clock
        self._counters = {}
        self._timings = {}

    def count(self, name, amount=1):
        self._counters[name] = self._counters.get(name, 0) + amount

    def counter(self, name):
        return self._counters.get(name, 0)

    @contextmanager
    def time(self, name):
        started = self._clock()
        try:
            yield
        finally:
            elapsed = self._clock() - started
            entry = self._timings.setdefault(name, {"count": 0, "total": 0.0, "max": 0.0})
            entry["count"] += 1
            entry["total"] += elapsed
            entry["max"] = max(entry["max"], elapsed)

    def observe(self, name, value):
        self._observations.setdefault(name, []).append(value)

    def percentile(self, name, p):
        values = sorted(self._observations.get(name, []))
        # TODO: nearest rank
        rank =

    def snapshot(self):
        return {"counters": dict(self._counters), "timings": {name: dict(entry) for name, entry in self._timings.items()}}
