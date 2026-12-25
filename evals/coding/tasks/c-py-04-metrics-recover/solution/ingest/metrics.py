"""Counters and stage timers of a run."""

import math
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
        self._observations = {}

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
            self.observe(name, elapsed)
            entry = self._timings.setdefault(name, {"count": 0, "total": 0.0, "max": 0.0})
            entry["count"] += 1
            entry["total"] += elapsed
            entry["max"] = max(entry["max"], elapsed)

    def observe(self, name, value):
        """Records one number under `name`; `time(name)` records its elapsed seconds this way too."""
        self._observations.setdefault(name, []).append(value)

    def percentile(self, name, p):
        """The nearest-rank percentile `p` (0 to 100) of what was observed under `name`: the value at rank `ceil(p / 100 * n)`, at least 1, of the sorted values."""
        if not 0 <= p <= 100:
            raise ValueError("percentile must be between 0 and 100")
        values = sorted(self._observations.get(name, []))
        if not values:
            raise ValueError(f"no observations for {name}")
        rank = max(1, math.ceil(p / 100 * len(values)))
        return values[rank - 1]

    def observed(self):
        """The names that have observations, sorted."""
        return sorted(self._observations)

    def snapshot(self):
        return {"counters": dict(self._counters), "timings": {name: dict(entry) for name, entry in self._timings.items()}}
