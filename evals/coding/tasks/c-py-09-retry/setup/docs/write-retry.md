# Write retries

A write to the sink that fails can be repeated before the run ends. By default nothing is repeated and a failing write ends the run as it does today.

## Settings

- `[pipeline] write_retries` is how many times a failed write is repeated: a whole number, `0` by default (no repeat). It is read like every other setting (`${NAME:-fallback}` and `INGEST_PIPELINE_WRITE_RETRIES` work). A negative number is a `ConfigError` whose message contains `write_retries`: `Pipeline` raises it, as it does for `batch_size`, so `build` raises it for a settings file.
- `[pipeline] write_pause` is the pause before each repeat: a duration like the other durations, `1s` by default, held as seconds in a float (`250ms` is `0.25`).
- `ingest run --write-retries N` is the same as `write_retries = N` for that run, and wins over the settings file and over the environment, also when `N` is `0`. `ingest run` sets the attribute from the option after the pipeline is built, as it does for `--batch-size`.
- `Pipeline` takes the keywords `write_retries` (default `0`), `write_pause` (default `1.0`) and `sleep` (default `time.sleep`), and keeps the first two as attributes of those names, as it does `batch_limit`. It pauses by calling `sleep(pause)` with the pause in seconds, so that a test can pass a function that does not wait. `build` and `main` take a keyword `sleep` (default `None`, which means `time.sleep`) and pass it on, as `main` does with `fetch`; `build` gives the `Pipeline` the two settings. `sleep` is used for this pause only, not for the tries of a source or a sink that the `[retry]` settings govern.
- `ingest check-config` prints the two settings with the others. docs/config.md has a row for each key and names the option `--write-retries` next to `--batch-size`, and ingest.sample.ini shows both keys with their defaults.

## What is repeated

- Only a `SinkError` raised by `sink.write(batch)` is repeated. Any other exception ends the run at once, with no repeat and no pause.
- A batch is written at most `write_retries + 1` times. Before each repeat `sleep(write_pause)` is called once, also when the pause is `0`. Every repeat waits the same pause: it does not double as the `[retry]` delay does. There is no pause after the last failure and none after a success.
- A repeat sends the batch as the first attempt was given it, the same records in the same order. The records are not read again from the source, not validated, not put through a transform and not passed through deduplication again: the source, the validation and `dedupe_key` see each record once, so no record of a repeated batch is left out as a duplicate of itself. The next batch is read only after this one was delivered, as today.
- A sink that raised may have kept some of the records of the batch; what it keeps is its own business. A repeat sends the whole batch again, not the part the sink did not keep. A sink may change the list it is given (it may take records out of it as it writes them): every attempt is given a list that holds the batch as the first attempt was given it, whatever an earlier attempt did to its list.
- When the last attempt fails, the run ends with the `SinkError` of that attempt, the same exception the sink raised and not a wrapped one, as a failing write ended the run before, whatever `on_error` says (it is about records that fail validation, not about the sink); no later record is read from the source. `ingest run` then ends with exit code 1, prints `ingest: ` and the message to the standard error and prints no counters, as before. `sink.close()` is called once, after the last attempt, as before and not between attempts.

## Counters

- `written` and `batches` count a batch once, when its write has returned, however many attempts it took; `written` grows by the length of the batch as it was first handed to the sink, also when the sink takes records out of the list it was given. A batch whose attempts all failed is in neither; the batches delivered before it stay counted.
- There is one more counter, `retries`: the number of repeats that were started. A run in which no repeat was started has no such counter (also when a write failed and `write_retries` is `0`), and its counters are as before.
- `read` and `invalid`, and the `count` of the `validate` timing, are those of a run without repeats.
- The `write` timing has one entry for each attempt: its `count` is the number of attempts. The pause is not part of any entry.
