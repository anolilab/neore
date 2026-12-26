"""Where records come from: a list in memory, a JSONL or CSV file, or an HTTP feed (fetched through a function the caller supplies)."""

import csv
import io
import json
import os
import re

from retrylite import Policy, Retrier, RetryError

from .errors import SourceError
from .records import from_dict

_REFERENCE = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}")


def _policy(attempts, delay, retry_on, sleep):
    options = {} if sleep is None else {"sleep": sleep}
    return Policy(max_attempts=attempts, base_delay=delay, retry_on=retry_on, **options)


def expand_url(url, env):
    """Fills `${NAME}` and `${NAME:-fallback}` in a feed address from `env`."""

    def replace(match):
        name, fallback = match.group(1), match.group(2)
        if name in env:
            return env[name]
        if fallback is not None:
            return fallback
        raise SourceError(f"the variable {name} is not set")

    return _REFERENCE.sub(replace, url)


class ListSource:
    """Records given as mappings."""

    def __init__(self, items):
        self._items = list(items)

    def __iter__(self):
        for item in self._items:
            yield from_dict(item)


class FileSource:
    """A JSONL or CSV file, one record per line."""

    def __init__(self, path, fmt="jsonl", attempts=3, delay=0.0, sleep=None):
        self._path, self._format, self._attempts, self._delay = path, fmt, attempts, delay
        self._sleep = sleep

    def _read(self):
        with open(self._path, encoding="utf-8") as handle:
            return handle.read()

    def __iter__(self):
        try:
            text = Retrier(_policy(self._attempts, self._delay, (OSError,), self._sleep)).call(self._read)
        except RetryError as error:
            raise SourceError(str(error)) from error
        if self._format == "csv":
            for row in csv.DictReader(io.StringIO(text)):
                yield from_dict(row)
            return
        for number, line in enumerate(text.splitlines(), 1):
            if not line.strip():
                continue
            try:
                yield from_dict(json.loads(line))
            except json.JSONDecodeError as error:
                raise SourceError(f"line {number}: {error.msg}") from error


class HttpSource:
    """A JSON array served at a URL. `fetch(url, timeout)` returns the body as text; it is the caller's (a test passes a fake)."""

    def __init__(self, url, fetch, timeout=30.0, attempts=3, delay=0.0, env=None, sleep=None):
        self._url = expand_url(url, os.environ if env is None else env)
        self._fetch, self._timeout, self._attempts, self._delay, self._sleep = fetch, timeout, attempts, delay, sleep

    @property
    def url(self):
        return self._url

    def __iter__(self):
        try:
            body = Retrier(_policy(self._attempts, self._delay, (Exception,), self._sleep)).call(lambda: self._fetch(self._url, self._timeout))
        except RetryError as error:
            raise SourceError(f"{self._url}: {error}") from error
        try:
            items = json.loads(body)
        except json.JSONDecodeError as error:
            raise SourceError(f"{self._url}: not JSON: {error.msg}") from error
        if not isinstance(items, list):
            raise SourceError(f"{self._url}: expected an array")
        for item in items:
            yield from_dict(item)
