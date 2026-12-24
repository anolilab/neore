# ingest

Reads records from a source (a list, a JSONL or CSV file, an HTTP feed), validates them, applies a few transforms and writes them in batches to a sink.

```text
ingest/config.py     settings: INI file, ${VAR:-fallback} references, environment overrides
ingest/records.py    the record type
ingest/validate.py   the rules a record must satisfy
ingest/transforms.py steps that change records in flight
ingest/sources.py    list, file and HTTP sources (reads are retried)
ingest/sinks.py      memory and JSONL sinks (writes are retried)
ingest/schedule.py   when a run is due; waiting for a dependency
ingest/metrics.py    counters and stage timers
ingest/pipeline.py   the pipeline and its builder
ingest/cli.py        python -m ingest run|check-config|probe
vendor/retrylite     the one dependency, vendored; do not edit
docs/config.md       every setting
```

Run the tests offline with `python3 -m unittest discover -s tests -t .` after putting `vendor` on the import path (`PYTHONPATH=vendor`).
