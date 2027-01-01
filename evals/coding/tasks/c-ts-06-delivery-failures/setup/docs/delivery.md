# Delivery failures

A destination can fail to write: the `print` of a console destination throws, or the `append` of a file destination does. Today the error is thrown out of the call that was running. A destination can now say what becomes of the lines it could not write.

## Settings

- `onError` is a key of a destination. It is a string, it has no top-level key and no environment variable. Its value is exactly `drop` or exactly `fallback:<name>`, where `<name>` is the name of a destination.
- Any other value (`fallback:` with no name, `Drop`, a number) is a configuration error that names `onError`. A `<name>` that is not the name of a destination is a configuration error that names `onError` and that name, as a rule does that names a destination that is not defined.
- A destination that is named by an `onError` and is a console or a file destination (one that can fail) needs an `onError` of its own: without it the configuration is in error, and the message names `onError` and that destination. A memory destination needs none, and accepts one (an `onError` of `drop` or of a fallback that exists) without using it.
- A destination that names itself, or a chain of fallbacks that comes back to a destination on it (`a` falls back to `b` and `b` to `a`), is a configuration error. Its message names `onError` and shows the cycle written with ` -> `, from the first destination of `destinations` that lies on a cycle and ending with that destination again (`a -> b -> a`, `a -> a`), and nothing else of the chain: a chain that only leads into a cycle is reported by the cycle alone. Two destinations that fall back to the same third one are not a cycle.
- `docs/config.md` and `relay.sample.json` show the key, its two forms and the statistic `failed`; the sample loads and has at least one destination with `onError`.

## What fails

- A console destination fails a line when `print` throws for it.
- A file destination fails when `append` throws. It learns of that only when it flushes, which is later than the `route` call that wrote most of the lines, or in `close()`. Then every line of the buffer that was being written has failed, together: the buffer is emptied, and the lines are handled by `onError` in the order in which they were written, each one once. None of them stays in the buffer for a later flush, and a later flush never writes them. The line of the `route` call that caused the flush is one of them.
- A memory destination cannot fail.

## What `onError` does

- `drop`: the failed lines are discarded.
- `fallback:<name>`: the destination with that name is written the failed lines, in order, each with `write` as any line is, with the `now` of the `route` call that was running (while the router closes, the `now` of its last `route` call, `0` when there was none). The failed destination does not write them.
- The fallback is a destination like any other: its own buffer and its own `onError` apply to the lines it is given. If it fails them in turn, they are handled by its `onError`, and so on down the chain, until one writes them or one drops them.
- A destination without `onError` is as it is today: the error is thrown out of `route` or `close`, and a file destination keeps the lines of the failed flush in its buffer for the next flush.
- `route` returns the names of the destinations the rules named, exactly as it does today, whether or not a destination failed: a failure can come later than the call.

## The router

- `close()` of the router leaves nothing in the buffer of a destination that has an `onError` or is a fallback, whatever the order of `destinations`. That includes lines that a destination hands to its fallback while it is closing: the fallback writes them too, also when it is listed before the destination that falls back to it, and also when it falls back to a third one in turn.
- `delivered` counts lines as it does today: a line is counted when `route` hands it to a destination. A line given to a fallback is not counted again. A line that is discarded is taken out of `delivered` again at the moment it is discarded (for a file destination, at its flush).
- `stats.failed` is the number of lines that were discarded. A line that a fallback writes is not failed. `failed` is there, starting at 0, only when at least one destination has an `onError`; without one the statistics look as they always did, in the router and in the JSON the program prints.
- A line that `route` handed to a destination is never `unmatched`, whatever became of it.

## The command line

- The program reads `stats.failed` after `close()`, so that a failure that only shows while closing counts. After the line with the statistics, when `stats.failed` is above 0, it writes `relay: N lines not written` with `io.error` (`relay: 1 line not written` for one) and exits with 3. Otherwise it writes nothing more and exits with 0, as it does today. A configuration error still exits with 1 and a mistake in the arguments with 2.
- `--help` gains a paragraph that starts with the line `exit codes:` and has one line for each of the codes 0, 1, 2 and 3, each indented by two spaces and made of the code, a space and a short meaning. The line of 3 names `onError`.
