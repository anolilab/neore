# Configuration

The configuration is one JSON object; an unknown key anywhere is an error, and all problems are reported together.

| Key | Default | Meaning |
| --- | --- | --- |
| `destinations` | required | a list of destinations, see below |
| `rules` | required | a list of rules, see below |
| `maxLineLength` | `4096` | longest input line accepted, in characters; longer lines are counted and dropped |
| `flushInterval` | `1000` | milliseconds a file destination buffers lines before it writes; the default of every destination that has no `flushInterval` of its own |
| `suppressFor` | `0` | milliseconds a destination leaves out a line it has just written (`0` is off); the default of every destination that has no `suppressFor` of its own, see `suppress.md` |

The numbers can be overridden from the environment: `RELAY_MAX_LINE_LENGTH` and `RELAY_FLUSH_INTERVAL` and `RELAY_SUPPRESS_FOR` (the key in capitals, words separated by underscores).

## Destinations

`name` (unique), `kind` (`console`, `file` or `memory`), `path` (a `file` destination needs one) and optionally `flushInterval` and `suppressFor`.

## Rules

`when` is an expression (see the header of `src/rules.ts`; empty matches every line), `to` the names of the destinations, `template` the output
(see `src/format.ts`; the default is `{ts} {level} {msg}`). A line goes to every rule that matches it, and a rule that names a destination that is not defined is an error.
