"""When a run is due: an interval, on certain weekdays, and waiting for a dependency to become ready."""

from datetime import datetime, timedelta, timezone

from retrylite import Policy, Retrier, RetryError

from .errors import IngestError

DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]


def due(last_run, interval, now, days=tuple(DAYS)):
    """Whether a run is due at `now` (timezone-aware): never run before, or `interval` seconds since the last one, and `now` falls on one of `days`."""
    if DAYS[now.weekday()] not in days:
        return False
    if last_run is None:
        return True
    return now - last_run >= timedelta(seconds=interval)


def next_due(last_run, interval, days=tuple(DAYS)):
    """The first moment after `last_run + interval` that falls on an allowed weekday (at the same time of day)."""
    moment = last_run + timedelta(seconds=interval)
    for _ in range(8):
        if DAYS[moment.weekday()] in days:
            return moment
        moment += timedelta(days=1)
    raise IngestError("no allowed weekday")


def parse_stamp(text):
    """`2026-03-04T05:06:07Z` as an aware datetime."""
    return datetime.strptime(text, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)


def wait_until_ready(probe, attempts=5, delay=0.0, sleep=None):
    """Calls `probe()` until it stops raising; raises `IngestError` when it never does."""
    options = {} if sleep is None else {"sleep": sleep}
    try:
        return Retrier(Policy(max_attempts=attempts, base_delay=delay, **options)).call(probe)
    except RetryError as error:
        raise IngestError(f"not ready after {error.attempts} attempts") from error
