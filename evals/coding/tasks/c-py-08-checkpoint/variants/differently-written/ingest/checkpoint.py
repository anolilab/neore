"""The checkpoint file: one JSON object with the position."""

import json
from pathlib import Path

from .errors import IngestError


def read(name):
    path = Path(name)
    if not path.exists():
        return 0
    try:
        raw = path.read_bytes()
    except OSError as error:
        raise IngestError(f"checkpoint file {name} cannot be read: {error}") from error
    try:
        data = json.loads(raw.decode("utf-8"))
    except ValueError:
        data = None
    found = data.get("position", -1) if isinstance(data, dict) else -1
    if type(found) is not int or found < 0:
        raise IngestError(f"checkpoint file {name} is damaged")
    return found


def write(name, position):
    path = Path(name)
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary = path.with_name(path.name + ".tmp")
        temporary.write_text(json.dumps({"position": position}) + "\n", encoding="utf-8")
        temporary.replace(path)
    except OSError as error:
        raise IngestError(f"checkpoint file {name} cannot be written: {error}") from error
