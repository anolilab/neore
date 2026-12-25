"""Where records go: kept in memory, or appended to a JSONL file in batches."""

import json
import os
import re

from retrylite import Policy, Retrier, RetryError

from .errors import SinkError

_REFERENCE = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}")


def expand_path(path, env):
    """Fills `${NAME}` and `${NAME:-fallback}` in a file name from `env`."""

    def replace(match):
        name, fallback = match.group(1), match.group(2)
        if name in env:
            return env[name]
        if fallback is not None:
            return fallback
        raise SinkError(f"the variable {name} is not set")

    return _REFERENCE.sub(replace, path)


class MemorySink:
    def __init__(self):
        self.batches = []

    def write(self, batch):
        self.batches.append(list(batch))

    @property
    def records(self):
        return [record for batch in self.batches for record in batch]

    def close(self):
        pass


class JsonlSink:
    """Appends each record as a JSON line. A failed write is retried."""

    def __init__(self, path, attempts=3, delay=0.0, env=None, sleep=None):
        self.path = expand_path(path, os.environ if env is None else env)
        self._attempts, self._delay, self._sleep = attempts, delay, sleep
        self.written = 0

    def _append(self, lines):
        os.makedirs(os.path.dirname(os.path.abspath(self.path)), exist_ok=True)
        with open(self.path, "a", encoding="utf-8") as handle:
            handle.write("".join(lines))

    def write(self, batch):
        lines = [json.dumps(record.to_dict(), sort_keys=True) + "\n" for record in batch]
        options = {} if self._sleep is None else {"sleep": self._sleep}
        try:
            Retrier(Policy(max_attempts=self._attempts, base_delay=self._delay, retry_on=(OSError,), **options)).call(lambda: self._append(lines))
        except RetryError as error:
            raise SinkError(f"{self.path}: {error}") from error
        self.written += len(lines)

    def close(self):
        pass
