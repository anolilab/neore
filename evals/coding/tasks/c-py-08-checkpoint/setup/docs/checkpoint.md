# Checkpoint

With a checkpoint file, a run that ended early is continued by the next run: it goes on after the last record that was delivered. No record is written twice and none is lost.

## Settings

- `[pipeline] checkpoint_path` names the checkpoint file. It is empty by default, which means no checkpoint: no file is read or written and the counters are as before. It is read like every other setting (`${NAME:-fallback}` and `INGEST_PIPELINE_CHECKPOINT_PATH` work).
- `ingest run --checkpoint PATH` is the same as `checkpoint_path = PATH` for that run, and wins over the settings file and over the environment. `--checkpoint ""` turns the checkpoint off for that run.
- `Pipeline` takes a keyword `checkpoint_path` (default `""`) and keeps it as an attribute of that name, as it does `batch_limit`; `build` gives it the setting, and `ingest run` sets the attribute from the option after the pipeline is built, as it does for `--batch-size`.
- `ingest check-config` prints the setting with the others. docs/config.md has a row for the key and names the option `--checkpoint` next to `--batch-size`, and ingest.sample.ini shows the key (empty).

## Delivered, and the position

- A sink is any object with `write(batch)` (a list of records) and `close()`; `write` raises a `SinkError` when it fails. A source is any iterable of records.
- A record is delivered when the `write(batch)` of the sink that was given its batch has returned. A record of a batch whose write raised is not delivered, and neither is a record that was read but still waits for its batch when the run ends with an error. The next run reads such a record again.
- The checkpoint is a position: the number of records the source gave, counted from the first, up to and including the last record of the last delivered batch. Every record the source gave counts, whether the run left it out or not. A blank line of a JSONL file (empty, or only spaces) is no record, as before.
- The file is written after each delivered batch, with the position of that batch. A run that reaches the end of the source with every batch delivered writes the number of records the source gave in all, also when it delivered no batch.
- A run that ends with an error leaves the file as its last delivered batch wrote it, or as it found it when it delivered no batch (a file that was missing stays missing).
- The file holds one JSON object with the one key `position`, a whole number, as the text `{"position": 6}` and a line feed. Each write replaces the whole file; the folders of the path are made when they are missing. A file that cannot be written ends the run with an `IngestError` that names the path.
- The position counts records, not batches: the run that continues may use another `batch_size`.

## Continuing

- When the run starts it reads the file. A missing file means position 0. A file that exists but cannot be read ends the run, like a damaged one below, with an `IngestError` that names the path, before the source is read or the sink touched.
- Spaces and line feeds around the JSON object do not matter when the file is read. A file that is not a JSON object with a `position` that is a whole number of 0 or more (it is empty, it is not JSON, it is not an object, `position` is missing, negative or text) is damaged. The run then ends with an `IngestError` whose message contains `damaged` and the path as the setting gives it, before it reads the source or touches the sink, and the file stays as it is. `ingest run` ends with exit code 1, prints no counters and writes `ingest: ` and the message to the standard error, as for any error.
- With a position above 0 the run passes over the first that many records of the source: they are read from the source and nothing more; they are not validated, counted, written or put through a transform. This holds for every source (`list`, `file` with JSONL or CSV, and `http`, which is fetched again).
- A source that gives fewer records than the position is an `IngestError` whose message contains `past the end`: the run ends before it writes to the sink, and the file stays as it is.
- Deduplication (`dedupe_key`) is as before: it remembers the records of this run only.

## Counters

- With a checkpoint there is one more counter, `resumed`: the position the run started from, `0` when there was no file. Without a checkpoint there is no such counter.
- `read`, `invalid`, `written` and `batches` count what this run handled, that is the records after the position. `pipeline.errors` lists the records this run rejected. A counter that was not counted is not in the mapping, as before: a run that found nothing new has the counters `{"resumed": N}` and nothing else.
- `ingest run` prints the counters as before, with it, and ends with exit code 0 when the run ends, a continued run as any other. A run that ends with an error ends with exit code 1 and prints no counters, as before.
