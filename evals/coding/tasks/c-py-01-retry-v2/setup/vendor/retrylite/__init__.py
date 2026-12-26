"""retrylite 2.0.0: call a function again when it raises. Vendored; do not edit.

    from retrylite import Policy, Retrier, RetryError

    retrier = Retrier(Policy(max_attempts=3, base_delay=0.5, retry_on=(OSError,)))
    value = retrier.call(fetch, url)

`Retrier.call(fn, *args, **kwargs)` calls `fn` up to `policy.max_attempts` times, sleeping `base_delay` seconds (doubled after every failure) between calls,
and returns its result. When every attempt raised, it raises `RetryError` with the number of calls as `attempts` and the last error as `last_error` (and as
`__cause__`). Only exceptions of the types in `policy.retry_on` are retried; any other propagates at once.

Version 1's `retry(fn, attempts=..., delay=..., on=..., sleep=...)` and `GaveUp` are gone: the same settings are the fields of `Policy`
(`max_attempts`, `base_delay`, `retry_on`, `sleep`), and `GaveUp` is `RetryError`.
"""

import time
from dataclasses import dataclass
from typing import Callable

__version__ = "2.0.0"


class RetryError(Exception):
    """Every attempt failed."""

    def __init__(self, attempts, last_error):
        super().__init__(f"gave up after {attempts} attempts: {last_error}")
        self.attempts = attempts
        self.last_error = last_error


@dataclass(frozen=True)
class Policy:
    max_attempts: int = 3
    base_delay: float = 0.0
    retry_on: tuple = (Exception,)
    sleep: Callable = time.sleep

    def __post_init__(self):
        if self.max_attempts < 1:
            raise ValueError("attempts must be at least 1")


class Retrier:
    def __init__(self, policy):
        self.policy = policy

    def call(self, fn, *args, **kwargs):
        policy = self.policy
        pause = policy.base_delay
        for count in range(1, policy.max_attempts + 1):
            try:
                return fn(*args, **kwargs)
            except policy.retry_on as error:
                if count == policy.max_attempts:
                    raise RetryError(count, error) from error
                if pause > 0:
                    policy.sleep(pause)
                pause *= 2
        raise AssertionError("unreachable")
