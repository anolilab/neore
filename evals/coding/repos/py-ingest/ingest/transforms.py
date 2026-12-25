"""Steps that change records on their way through the pipeline. A transform takes an iterable of records and returns an iterable."""


def normalize_kind(records):
    """Lower-cases and strips the kind."""
    for record in records:
        yield record.__class__(record.id, record.at, record.kind.strip().lower(), record.amount, record.attrs)


def drop_nulls(records):
    """Removes attributes whose value is None or an empty string."""
    for record in records:
        kept = {key: value for key, value in record.attrs.items() if value not in (None, "")}
        yield record.__class__(record.id, record.at, record.kind, record.amount, kept)


def keep_fields(records, fields):
    """Keeps only the attributes named in `fields` (all of them when `fields` is empty)."""
    names = set(fields)
    for record in records:
        if not names:
            yield record
        else:
            yield record.__class__(record.id, record.at, record.kind, record.amount, {k: v for k, v in record.attrs.items() if k in names})


def rename_attr(records, old, new):
    for record in records:
        if old in record.attrs:
            attrs = dict(record.attrs)
            attrs[new] = attrs.pop(old)
            yield record.__class__(record.id, record.at, record.kind, record.amount, attrs)
        else:
            yield record


def dedupe(records, key):
    """Drops a record whose `key` (an attribute name, or `id`) was seen before; the first one wins."""
    seen = set()
    for record in records:
        value = record.id if key == "id" else record.attrs.get(key)
        if value is not None and value in seen:
            continue
        if value is not None:
            seen.add(value)
        yield record


def enrich(records, lookup, attr, source_attr):
    """Adds `attr` from `lookup[record.attrs[source_attr]]` when both exist."""
    for record in records:
        found = lookup.get(record.attrs.get(source_attr))
        yield record.with_attrs(**{attr: found}) if found is not None else record


def batched(records, size):
    """Groups records into lists of at most `size`."""
    batch = []
    for record in records:
        batch.append(record)
        if len(batch) == size:
            yield batch
            batch = []
    if batch:
        yield batch
