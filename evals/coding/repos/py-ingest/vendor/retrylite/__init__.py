"""retrylite 1.3.0: call a function again when it raises. Vendored; do not edit.

    from retrylite import retry, GaveUp

    value = retry(fetch, attempts=3, delay=0.5)

`retry` calls `fn` up to `attempts` times, sleeping `delay` seconds (doubled after every failure) between calls, and returns its result.
When every attempt raised, it raises `GaveUp` with the last error as `__cause__` and the number of calls as `attempts`.
Only exceptions of the types in `on` (default: `Exception`) are retried; any other propagates at once.
"""

import time

__version__ = "1.3.0"


class GaveUp(Exception):
    """Every attempt failed."""

    def __init__(self, attempts, last):
        super().__init__(f"gave up after {attempts} attempts: {last}")
        self.attempts = attempts
        self.last = last


def retry(fn, attempts=3, delay=0.0, on=(Exception,), sleep=time.sleep):
    if attempts < 1:
        raise ValueError("attempts must be at least 1")
    pause = delay
    for count in range(1, attempts + 1):
        try:
            return fn()
        except on as error:
            if count == attempts:
                raise GaveUp(count, error) from error
            if pause > 0:
                sleep(pause)
            pause *= 2
    raise AssertionError("unreachable")
