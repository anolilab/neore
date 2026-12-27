"""A record is one event: an id, a time, a kind, a number and free-form attributes."""

from dataclasses import dataclass, field

from .errors import ValidationError


@dataclass(frozen=True)
class Record:
    id: str
    at: str  # ISO date and time, `2026-03-04T05:06:07Z`
    kind: str
    amount: float = 0.0
    attrs: dict = field(default_factory=dict)

    def to_dict(self):
        out = {"id": self.id, "at": self.at, "kind": self.kind, "amount": self.amount}
        if self.attrs:
            out["attrs"] = dict(self.attrs)
        return out

    def with_attrs(self, **changes):
        merged = dict(self.attrs)
        merged.update(changes)
        return Record(self.id, self.at, self.kind, self.amount, merged)


_KNOWN = {"id", "at", "kind", "amount", "attrs"}


def from_dict(data):
    """Builds a record from a mapping; fields that are not part of a record go into `attrs`."""
    if not isinstance(data, dict):
        raise ValidationError(f"a record is an object, not {type(data).__name__}")
    for name in ("id", "at", "kind"):
        if name not in data or data[name] in (None, ""):
            raise ValidationError(f"the field {name} is required", field=name)
    attrs = dict(data.get("attrs") or {})
    attrs.update({key: value for key, value in data.items() if key not in _KNOWN})
    try:
        amount = float(data.get("amount", 0.0) or 0.0)
    except (TypeError, ValueError):
        raise ValidationError(f"amount is not a number: {data.get('amount')!r}", field="amount") from None
    return Record(str(data["id"]), str(data["at"]), str(data["kind"]), amount, attrs)


class Rejected:
    """What a source found where a record should be: the item as it was read and why it is no record."""

    def __init__(self, raw, error):
        self.raw, self.error = raw, error


def check(data):
    """`from_dict`, but an item that is no record comes back as a `Rejected` instead of raising."""
    try:
        return from_dict(data)
    except ValidationError as error:
        return Rejected(data, error)
