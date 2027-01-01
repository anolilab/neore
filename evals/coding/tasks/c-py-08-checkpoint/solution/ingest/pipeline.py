"""The pipeline: source -> validate -> transforms -> sink, in batches, with an error policy and counters."""

import json
import os
from itertools import islice

from . import transforms
from .config import Config
from .errors import ConfigError, IngestError, ValidationError
from .metrics import Metrics
from .sinks import JsonlSink, MemorySink
from .sources import FileSource, HttpSource, ListSource
from .validate import validate


class Pipeline:
    """Reads every record of `source`, validates it, applies the transforms and writes the batches to `sink`.

    With `on_error="skip"` a record that fails validation is counted and left out; with `"stop"` the run ends with the error.
    With a `checkpoint_path` the run continues after the records an earlier run delivered (docs/checkpoint.md).
    """

    def __init__(self, source, sink, batch_limit=50, on_error="skip", dedupe_key="", fields=(), kinds=(), required=(), checkpoint_path="", metrics=None):
        if batch_limit < 1:
            raise ConfigError("batch_size must be at least 1")
        self.source, self.sink = source, sink
        self.batch_limit, self.on_error, self.dedupe_key = batch_limit, on_error, dedupe_key
        self.fields, self.kinds, self.required = tuple(fields), tuple(kinds), tuple(required)
        self.checkpoint_path = checkpoint_path
        self._given = 0
        self.metrics = metrics if metrics is not None else Metrics()
        self.errors = []

    def _load_position(self):
        path = self.checkpoint_path
        try:
            with open(path, encoding="utf-8") as handle:
                text = handle.read()
        except FileNotFoundError:
            return 0
        except OSError as error:
            raise IngestError(f"the checkpoint {path} cannot be read: {error}") from error
        except ValueError:
            text = ""
        try:
            data = json.loads(text)
        except ValueError:
            data = None
        position = data.get("position") if isinstance(data, dict) else None
        if not isinstance(position, int) or isinstance(position, bool) or position < 0:
            raise IngestError(f"the checkpoint {path} is damaged")
        return position

    def _save_position(self):
        path = self.checkpoint_path
        try:
            os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
            with open(path, "w", encoding="utf-8") as handle:
                handle.write(json.dumps({"position": self._given}) + "\n")
        except OSError as error:
            raise IngestError(f"the checkpoint {path} cannot be written: {error}") from error

    def _records(self, start):
        """The records of the source after the first `start`; `_given` counts every record the source gave, passed over or not."""
        records = iter(self.source)
        passed = sum(1 for _ in islice(records, start))
        if passed < start:
            raise IngestError(f"the checkpoint {self.checkpoint_path} is past the end of the source: {start} records, the source has {passed}")
        self._given = start
        for record in records:
            self._given += 1
            yield record

    def _valid(self, start):
        for record in self._records(start):
            self.metrics.count("read")
            try:
                with self.metrics.time("validate"):
                    yield validate(record, self.kinds, self.required)
            except ValidationError as error:
                self.metrics.count("invalid")
                self.errors.append((record.id, str(error)))
                if self.on_error == "stop":
                    raise

    def run(self):
        """Runs to the end and returns the counters. A failing source or sink ends the run with its error."""
        start = self._load_position() if self.checkpoint_path else 0
        if self.checkpoint_path:
            self.metrics.count("resumed", start)
        stream = transforms.normalize_kind(self._valid(start))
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
                if self.checkpoint_path:
                    self._save_position()
            if self.checkpoint_path:
                self._save_position()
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
    return Pipeline(
        source,
        sink,
        batch_limit=config.get("pipeline", "batch_size"),
        on_error=config.get("pipeline", "on_error"),
        dedupe_key=config.get("pipeline", "dedupe_key"),
        fields=config.get("pipeline", "fields"),
        checkpoint_path=config.get("pipeline", "checkpoint_path"),
    )
