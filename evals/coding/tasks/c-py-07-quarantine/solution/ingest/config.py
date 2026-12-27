"""Settings: an INI file with `${NAME}` and `${NAME:-fallback}` in its values, and `INGEST_<SECTION>_<KEY>` environment variables over it.

    [source]
    kind = file
    path = ${DATA_DIR:-data}/events.jsonl

    [pipeline]
    batch_size = 50

Every key has a type and a default in `SCHEMA`; an unknown section or key is an error.
"""

import configparser
import re

from .errors import ConfigError

# section -> key -> (type name, default)
SCHEMA = {
    "source": {"kind": ("choice:file,list,http", "list"), "path": ("str", ""), "url": ("str", ""), "format": ("choice:jsonl,csv", "jsonl"), "timeout": ("duration", "30s")},
    "pipeline": {"batch_size": ("int", "50"), "on_error": ("choice:skip,stop,quarantine", "skip"), "quarantine_path": ("str", ""), "quarantine_limit": ("int", "0"), "dedupe_key": ("str", ""), "fields": ("list", "")},
    "sink": {"kind": ("choice:memory,jsonl", "memory"), "path": ("str", "")},
    "schedule": {"interval": ("duration", "15m"), "days": ("list", "mon,tue,wed,thu,fri")},
    "retry": {"attempts": ("int", "3"), "delay": ("duration", "500ms")},
}

_REFERENCE = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}")


def interpolate(text, env):
    """Replaces `${NAME}` by the variable and `${NAME:-fallback}` by the variable, or by the fallback when it is not set. An unset variable without a fallback is an error."""

    def replace(match):
        name, fallback = match.group(1), match.group(2)
        if name in env:
            return env[name]
        if fallback is not None:
            return fallback
        raise ConfigError(f"the variable {name} is not set")

    return _REFERENCE.sub(replace, text)


_DURATION = re.compile(r"^(\d+(?:\.\d+)?)(ms|s|m|h|d)$")
_UNITS = {"ms": 0.001, "s": 1, "m": 60, "h": 3600, "d": 86400}


def parse_duration(text):
    """`500ms`, `30s`, `15m`, `2h`, `1d` or a bare number of seconds, as seconds."""
    text = text.strip().lower()
    if re.fullmatch(r"\d+(\.\d+)?", text):
        return float(text)
    match = _DURATION.match(text)
    if match is None:
        raise ConfigError(f"not a duration: {text!r}")
    return float(match.group(1)) * _UNITS[match.group(2)]


def parse_bool(text):
    value = text.strip().lower()
    if value in ("1", "true", "yes", "on"):
        return True
    if value in ("0", "false", "no", "off"):
        return False
    raise ConfigError(f"not a boolean: {text!r}")


def parse_list(text):
    """A comma-separated list: spaces around items are dropped, empty items are skipped, and an item in double quotes may hold commas (`a, "b, c", d` is three items)."""
    items, current, quoted = [], [], False
    for char in text:
        if char == '"':
            quoted = not quoted
        elif char == "," and not quoted:
            items.append("".join(current).strip())
            current = []
        else:
            current.append(char)
    items.append("".join(current).strip())
    return [item for item in items if item]


def _convert(kind, text, where):
    try:
        if kind == "str":
            return text
        if kind == "int":
            return int(text)
        if kind == "bool":
            return parse_bool(text)
        if kind == "duration":
            return parse_duration(text)
        if kind == "list":
            return parse_list(text)
        if kind.startswith("choice:"):
            options = kind.split(":", 1)[1].split(",")
            if text not in options:
                raise ConfigError(f"{where}: {text!r} is not one of {', '.join(options)}")
            return text
    except ValueError:
        raise ConfigError(f"{where}: not a number: {text!r}") from None
    raise AssertionError(kind)


class Config:
    """The settings of a run: `config.get("pipeline", "batch_size")`."""

    def __init__(self, values):
        self._values = values

    def get(self, section, key):
        return self._values[section][key]

    def section(self, name):
        return dict(self._values[name])

    def as_dict(self):
        return {section: dict(values) for section, values in self._values.items()}


def env_name(section, key):
    """The variable that overrides a key: `INGEST_`, the section and the key in capitals."""
    return f"INGEST_{section.upper()}_{key.upper()}"


def load(text, env=None):
    """Reads INI text over the defaults, then applies the environment (`env` is a mapping; pass `os.environ`)."""
    env = {} if env is None else env
    parser = configparser.ConfigParser(interpolation=None)
    try:
        parser.read_string(text)
    except configparser.Error as error:
        raise ConfigError(str(error).replace("\n", " ")) from None
    for section in parser.sections():
        if section not in SCHEMA:
            raise ConfigError(f"unknown section [{section}]")
        for key in parser[section]:
            if key not in SCHEMA[section]:
                raise ConfigError(f"unknown key {key!r} in [{section}]")
    values = {}
    for section, keys in SCHEMA.items():
        values[section] = {}
        for key, (kind, default) in keys.items():
            raw = parser.get(section, key, fallback=default)
            raw = env.get(env_name(section, key), raw)
            values[section][key] = _convert(kind, interpolate(raw, env), f"[{section}] {key}")
    if values["pipeline"]["quarantine_limit"] < 0:
        raise ConfigError("[pipeline] quarantine_limit must not be negative")
    if values["pipeline"]["on_error"] == "quarantine" and not values["pipeline"]["quarantine_path"]:
        raise ConfigError("[pipeline] quarantine_path is required when on_error is quarantine")
    return Config(values)
