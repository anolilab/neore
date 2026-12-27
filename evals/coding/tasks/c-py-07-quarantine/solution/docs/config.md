# Settings

`ingest` reads an INI file (`--config FILE`). Every key has a default; an unknown section or key stops the run.
A value may hold `${NAME}` (the environment variable, an error when it is not set) or `${NAME:-fallback}` (the variable, or the fallback when it is not set; the fallback may contain any character except a closing brace).
The same references work in a source address and in a sink path that a program passes in at run time.
Every key can also be set in the environment as `INGEST_<SECTION>_<KEY>` (`INGEST_PIPELINE_BATCH_SIZE=10`); the environment wins over the file.

| Section | Key | Default | Meaning |
| --- | --- | --- | --- |
| `source` | `kind` | `list` | `file`, `list` or `http` |
| `source` | `path` | empty | the file of a `file` source |
| `source` | `url` | empty | the address of an `http` source |
| `source` | `format` | `jsonl` | `jsonl` or `csv` |
| `source` | `timeout` | `30s` | how long a fetch may take |
| `pipeline` | `batch_size` | `50` | records per write to the sink; must be at least 1 |
| `pipeline` | `on_error` | `skip` | `skip` leaves out a record that fails validation, `stop` ends the run, `quarantine` keeps it in a file and goes on (see `quarantine.md`) |
| `pipeline` | `quarantine_path` | empty | the file of the `quarantine` policy; required with it |
| `pipeline` | `quarantine_limit` | `0` | with `quarantine`, the run ends when more records than this were rejected; `0` means no limit |
| `pipeline` | `dedupe_key` | empty | drop a record whose attribute of this name was seen before (`id` works too) |
| `pipeline` | `fields` | empty | keep only these attributes; empty keeps all |
| `sink` | `kind` | `memory` | `memory` or `jsonl` |
| `sink` | `path` | empty | the file of a `jsonl` sink |
| `schedule` | `interval` | `15m` | the time between runs |
| `schedule` | `days` | `mon,tue,wed,thu,fri` | the weekdays a run may start |
| `retry` | `attempts` | `3` | tries for a read or a write that fails |
| `retry` | `delay` | `500ms` | the pause after the first failure; it doubles after each one |

`ingest run --batch-size N` overrides `batch_size` for one run, and `ingest run --quarantine PATH` turns the `quarantine` policy on for one run.

Durations are a number with `ms`, `s`, `m`, `h` or `d`, or a bare number of seconds. Lists are separated by commas; an item in double quotes may contain commas.
