"""Rejected records, kept in a file."""

import json
import pathlib

from .errors import SinkError


def _text_id(raw):
    found = raw.get("id") if isinstance(raw, dict) else None
    return str(found) if found not in (None, "") else None


class Quarantine:
    def __init__(self, path):
        self.path = path
        self.lines = 0

    def add(self, raw, error):
        target = pathlib.Path(self.path)
        row = dict(id=_text_id(raw), error=str(error), field=getattr(error, "field", None), record=raw)
        try:
            target.parent.mkdir(parents=True, exist_ok=True)
            with target.open("a", encoding="utf-8") as stream:
                stream.write(json.dumps(row, sort_keys=True, ensure_ascii=False, default=str))
                stream.write("\n")
        except OSError as problem:
            raise SinkError(f"{target}: {problem}") from problem
        self.lines += 1
