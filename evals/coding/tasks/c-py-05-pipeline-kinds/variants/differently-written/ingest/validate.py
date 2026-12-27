"""Rules a record must satisfy before it reaches a sink."""

import re

from .errors import ValidationError

_TIMESTAMP = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$")


def check_timestamp(record):
    if not _TIMESTAMP.match(record.at):
        raise ValidationError(f"at is not a UTC timestamp: {record.at!r}", field="at")


def check_amount(record, low=-1_000_000.0, high=1_000_000.0):
    if not low <= record.amount <= high:
        raise ValidationError(f"amount {record.amount} is outside {low}..{high}", field="amount")


def check_kind(record, allowed):
    wanted = sorted({name.strip().casefold() for name in allowed})
    if wanted and record.kind.strip().casefold() not in wanted:
        raise ValidationError("kind %r is not one of %s" % (record.kind, ", ".join(wanted)), field="kind")


def check_fields(record, required):
    """Every name in `required` must be an attribute of the record (or one of its own fields)."""
    for name in required:
        if name in ("id", "at", "kind", "amount"):
            continue
        if name not in record.attrs or record.attrs[name] in (None, ""):
            raise ValidationError(f"the attribute {name} is required", field=name)


def validate(record, kinds=(), required=()):
    """Runs every rule; the first failure raises `ValidationError`. Returns the record so calls can be chained."""
    check_timestamp(record)
    check_amount(record)
    check_kind(record, kinds)
    check_fields(record, required)
    return record
