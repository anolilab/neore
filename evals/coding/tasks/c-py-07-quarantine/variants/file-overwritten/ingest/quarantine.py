"""The file that keeps rejected records: one JSON line each, appended as they are rejected."""

import json
import os

from .errors import SinkError


class Quarantine:
    def __init__(self, path):
        self.path = path
        self.lines = 0

    def add(self, raw, error):
        """Appends one line for an item that was rejected, with `error` (a `ValidationError`) and `raw` (a mapping, or whatever the source read)."""
        entry = {"error": str(error), "field": getattr(error, "field", None), "id": _id_of(raw), "record": raw}
        line = json.dumps(entry, sort_keys=True, ensure_ascii=False, default=str) + "\n"
        try:
            os.makedirs(os.path.dirname(os.path.abspath(self.path)), exist_ok=True)
            with open(self.path, "a" if self.lines else "w", encoding="utf-8") as handle:
                handle.write(line)
        except OSError as problem:
            raise SinkError(f"{self.path}: {problem}") from problem
        self.lines += 1


def _id_of(raw):
    if isinstance(raw, dict):
        value = raw.get("id")
        return None if value in (None, "") else str(value)
    return None
