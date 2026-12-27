"""The pipeline: source -> validate -> transforms -> sink, in batches, with an error policy and counters."""

import os

from . import transforms
from .config import Config
from .errors import ConfigError, IngestError, ValidationError
from .metrics import Metrics
from .quarantine import Quarantine
from .records import Rejected
from .sinks import JsonlSink, MemorySink
from .sources import FileSource, HttpSource, ListSource
from .validate import validate


class Pipeline:
    """Reads every record of `source`, validates it, applies the transforms and writes the batches to `sink`.

    With `on_error="skip"` a record that fails validation is counted and left out; with `"stop"` the run ends with the error.
    """

    def __init__(self, source, sink, batch_limit=50, on_error="skip", dedupe_key="", fields=(), kinds=(), required=(), metrics=None, quarantine=None, quarantine_limit=0):
        if batch_limit < 1:
            raise ConfigError("batch_size must be at least 1")
        self.source, self.sink = source, sink
        self.batch_limit, self.on_error, self.dedupe_key = batch_limit, on_error, dedupe_key
        self.fields, self.kinds, self.required = tuple(fields), tuple(kinds), tuple(required)
        self.metrics = metrics if metrics is not None else Metrics()
        self.errors = []
        self.quarantine = quarantine
        self.quarantine_limit = quarantine_limit

    def _reject(self, raw, ident, error):
        self.metrics.count("invalid")
        self.errors.append((ident, str(error)))
        if self.quarantine is not None:
            self.quarantine.add(raw, error)
            self.metrics.count("quarantined")
            if self.quarantine_limit and self.quarantine.lines > self.quarantine_limit:
                raise IngestError(f"too many rejected records: more than {self.quarantine_limit}")
        if self.on_error == "stop":
            raise error

    def _valid(self):
        items = self.source.read() if hasattr(self.source, "read") else self.source
        for record in items:
            self.metrics.count("read")
            if isinstance(record, Rejected):
                ident = record.raw.get("id") if isinstance(record.raw, dict) else None
                self._reject(record.raw, ident, record.error)
                continue
            try:
                with self.metrics.time("validate"):
                    yield validate(record, self.kinds, self.required)
            except ValidationError as error:
                self._reject(record.to_dict(), record.id, error)

    def run(self):
        """Runs to the end and returns the counters. A failing source or sink ends the run with its error."""
        if self.quarantine is not None:
            self.metrics.count("quarantined", 0)
        stream = transforms.normalize_kind(self._valid())
        stream = transforms.drop_nulls(stream)
        if self.dedupe_key:
            stream = transforms.dedupe(stream, self.dedupe_key)
        stream = transforms.keep_fields(stream, self.fields)
        try:
            for batch in transforms.batched(stream, self.batch_limit):
                with self.metrics.time("write"):
                    self.sink.write(batch)
                self.metrics.count("written", len(batch))
                self.metrics.count("batches")
        finally:
            self.sink.close()
        return self.metrics.snapshot()["counters"]


def build(config, fetch=None, records=None, env=None):
    """A pipeline from settings. `records` gives a `list` source its items; `fetch` serves an `http` source."""
    if not isinstance(config, Config):
        raise IngestError("build needs a Config")
    kind = config.get("source", "kind")
    attempts, delay = config.get("retry", "attempts"), config.get("retry", "delay")
    if kind == "file":
        source = FileSource(config.get("source", "path"), config.get("source", "format"), attempts, delay)
    elif kind == "http":
        if fetch is None:
            raise ConfigError("an http source needs a fetch function")
        source = HttpSource(config.get("source", "url"), fetch, config.get("source", "timeout"), attempts, delay, env=env)
    else:
        source = ListSource(records or [])
    if config.get("sink", "kind") == "jsonl":
        sink = JsonlSink(config.get("sink", "path"), attempts, delay, env=env)
    else:
        sink = MemorySink()
    quarantine = None
    if config.get("pipeline", "on_error") == "quarantine":
        held = os.path.abspath(config.get("pipeline", "quarantine_path"))
        others = [config.get("sink", "path")] if config.get("sink", "kind") == "jsonl" else []
        others += [config.get("source", "path")] if kind == "file" else []
        if any(held == os.path.abspath(other) for other in others if other):
            raise ConfigError("quarantine_path is also the file of the source or the sink")
        quarantine = Quarantine(held)
    return Pipeline(
        source,
        sink,
        batch_limit=config.get("pipeline", "batch_size"),
        on_error=config.get("pipeline", "on_error"),
        dedupe_key=config.get("pipeline", "dedupe_key"),
        fields=config.get("pipeline", "fields"),
        quarantine=quarantine,
        quarantine_limit=config.get("pipeline", "quarantine_limit"),
    )
