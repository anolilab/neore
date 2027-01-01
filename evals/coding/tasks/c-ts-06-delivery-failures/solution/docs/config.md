# Configuration

The configuration is one JSON object; an unknown key anywhere is an error, and all problems are reported together.

| Key | Default | Meaning |
| --- | --- | --- |
| `destinations` | required | a list of destinations, see below |
| `rules` | required | a list of rules, see below |
| `maxLineLength` | `4096` | longest input line accepted, in characters; longer lines are counted and dropped |
| `flushInterval` | `1000` | milliseconds a file destination buffers lines before it writes; the default of every destination that has no `flushInterval` of its own |

Both numbers can be overridden from the environment: `RELAY_MAX_LINE_LENGTH` and `RELAY_FLUSH_INTERVAL` (the key in capitals, words separated by underscores).

## Destinations

`name` (unique), `kind` (`console`, `file` or `memory`), `path` (a `file` destination needs one) and optionally `flushInterval` and `onError`.

`onError` says what becomes of the lines a destination could not write (its `print` or `append` threw): `drop` discards them, `fallback:<name>` writes them, in order, to the destination of that name. A destination that is named as a fallback and can fail needs an `onError` of its own, and a chain of fallbacks must not come back to a destination on it. Without `onError` the error is thrown, as before.
A run that has a destination with an `onError` counts the lines that were discarded as `failed` in its statistics; when there are any, the program writes `relay: N lines not written` to the error output and exits with 3 (1 is a configuration error, 2 a mistake in the arguments).

## Rules

`when` is an expression (see the header of `src/rules.ts`; empty matches every line), `to` the names of the destinations, `template` the output
(see `src/format.ts`; the default is `{ts} {level} {msg}`). A line goes to every rule that matches it, and a rule that names a destination that is not defined is an error.
