# Quarantine

With `on_error = quarantine` a record that is rejected is kept in a file for a person to look at, and the run goes on.

## Settings

- `[pipeline] on_error` takes a third value, `quarantine`. `[pipeline] quarantine_path` names the file. It is empty by default and is read like every other setting (`${NAME:-fallback}` and `INGEST_PIPELINE_QUARANTINE_PATH` work).
- Settings that choose `quarantine` and leave `quarantine_path` empty are an error when they are loaded; the message names `quarantine_path`. The command line ends with exit code 1 and reads no record.
- The quarantine file must not be the file of the `jsonl` sink or the file of a `file` source (compared as absolute paths). That is a settings error too, found when the pipeline is built from them; the message names `quarantine_path`.
- `quarantine_path` is ignored by the other two policies.
- `[pipeline] quarantine_limit` is a whole number, `0` by default, read like every other setting. A negative value or text that is not a whole number is a settings error that names `quarantine_limit`. With the `quarantine` policy and a limit above 0, a run that has rejected more than that many records ends with an `IngestError` whose message is `too many rejected records: more than N` (`N` is the limit): the line of the record that went over the limit is written first, the lines before it stay, and the counters are not printed. `ingest run` then writes `ingest: too many rejected records: more than N` to the standard error and ends with exit code 1. The other two policies ignore the limit.
- `ingest run --quarantine PATH` is the same as `on_error = quarantine` and `quarantine_path = PATH`, and wins over the settings file and over the environment.

## What is rejected

- A record that fails validation, as before.
- A record that cannot be made at all: `id`, `at` or `kind` is missing or empty, `amount` is not a number, or an item of a list or an HTTP feed is not an object. This holds for every source (`list`, `file` with JSONL or CSV, and `http`). Such a record is also an invalid record under the two other policies: `skip` leaves it out and counts it, `stop` ends the run with its `ValidationError`.
- A row of a CSV file that has more cells than the header names has the extra cells left out, whether the record is rejected or not: they are neither an attribute nor part of `record`.
- A line of a JSONL file that is not JSON, and a source that cannot be read, still end the run with a `SourceError`.

## What is written

- One line for each rejected record, appended to the file in the order the records were rejected. The file and its folders are made when they are missing; what an earlier run wrote stays.
- A line is a JSON object with the keys `error` (the message of the error), `field` (the field the error names, or `null`), `id` (the record's id as text, or `null` when it has none) and `record` (the record as a mapping: what it would be written as to a sink, or, for a record that could not be made, what the source read).
- Keys are in sorted order, characters are written as they are (never as `\uXXXX` escapes), the file is UTF-8, and each line ends with a line feed.
- The lines are in the file when the run ends, also when it ends with an error.

## Counters

- Every rejected record counts as read and as `invalid`, as a validation failure always did.
- With `quarantine` there is one more counter, `quarantined`, the number of lines written; it is `0` when nothing was rejected. The other two policies have no such counter.
- `ingest run` prints the counters as before, with it.
- After a run with the `quarantine` policy that wrote at least one line, `ingest run` also writes `ingest: N records quarantined in PATH` to the standard error, with `1 record` for one, and `PATH` as the setting gives it. A run that wrote no line prints nothing more, and neither do the other two policies.
