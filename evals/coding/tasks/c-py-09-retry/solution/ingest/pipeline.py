"""The pipeline: source -> validate -> transforms -> sink, in batches, with an error policy and counters."""

import time

from . import transforms
from .config import Config
from .errors import ConfigError, IngestError, SinkError, ValidationError
from .metrics import Metrics
from .sinks import JsonlSink, MemorySink
from .sources import FileSource, HttpSource, ListSource
from .validate import validate


class Pipeline:
    """Reads every record of `source`, validates it, applies the transforms and writes the batches to `sink`.

    With `on_error="skip"` a record that fails validation is counted and left out; with `"stop"` the run ends with the error.
    A write that raises a `SinkError` is repeated up to `write_retries` times with the same batch, `sleep(write_pause)` before each repeat.
    """

    def __init__(
        self, source, sink, batch_limit=50, on_error="skip", dedupe_key="", fields=(), kinds=(), required=(), metrics=None, write_retries=0, write_pause=1.0, sleep=time.sleep
    ):
        if batch_limit < 1:
            raise ConfigError("batch_size must be at least 1")
        if write_retries < 0:
            raise ConfigError("write_retries must not be negative")
        self.write_retries, self.write_pause = write_retries, write_pause
        self._sleep = time.sleep if sleep is None else sleep
        self.source, self.sink = source, sink
        self.batch_limit, self.on_error, self.dedupe_key = batch_limit, on_error, dedupe_key
        self.fields, self.kinds, self.required = tuple(fields), tuple(kinds), tuple(required)
        self.metrics = metrics if metrics is not None else Metrics()
        self.errors = []

    def _valid(self):
        for record in self.source:
            self.metrics.count("read")
            try:
                with self.metrics.time("validate"):
                    yield validate(record, self.kinds, self.required)
            except ValidationError as error:
                self.metrics.count("invalid")
                self.errors.append((record.id, str(error)))
                if self.on_error == "stop":
                    raise

    def _deliver(self, batch):
        """Writes a batch, repeating a failed write. Each attempt is given its own copy: a sink may change the list it is given."""
        size, repeats = len(batch), 0
        while True:
            try:
                with self.metrics.time("write"):
                    self.sink.write(list(batch))
                break
            except SinkError:
                if repeats >= self.write_retries:
                    raise
            repeats += 1
            self.metrics.count("retries")
            self._sleep(self.write_pause)
        self.metrics.count("written", size)
        self.metrics.count("batches")

    def run(self):
        """Runs to the end and returns the counters. A failing source or sink ends the run with its error."""
        stream = transforms.normalize_kind(self._valid())
        stream = transforms.drop_nulls(stream)
        if self.dedupe_key:
            stream = transforms.dedupe(stream, self.dedupe_key)
        stream = transforms.keep_fields(stream, self.fields)
        try:
            for batch in transforms.batched(stream, self.batch_limit):
                self._deliver(batch)
        finally:
            self.sink.close()
        return self.metrics.snapshot()["counters"]


def build(config, fetch=None, records=None, env=None, sleep=None):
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
        write_retries=config.get("pipeline", "write_retries"),
        write_pause=config.get("pipeline", "write_pause"),
        sleep=sleep,
    )
