# Repeat suppression

A destination can leave out a line that it wrote a moment ago.

## Settings

- `suppressFor` is a number of milliseconds. It is a key of a destination, and a top-level key (default `0`) that is the default of every destination that has none of its own. `0` means off.
- A destination's own value wins over the top-level one, `0` included: `suppressFor: 0` on a destination turns it off for that destination alone.
- A negative value, at either level, is a configuration error that names `suppressFor`.
- `RELAY_SUPPRESS_FOR` overrides the top-level key, as the two other variables do. Unlike them it may be `0`. A value that is not a number, is empty, or is negative is a configuration error that names the variable.
- `docs/config.md`, `relay.sample.json` and the text of `--help` list the key and its variable.

## What is left out

- Lines are compared per destination, on the text as rendered by the template, exactly.
- A destination writes a text the first time it sees it, and again whenever the last write of that text is `suppressFor` milliseconds or more in the past. A repeat that comes sooner is left out. The window starts at a write, never at a repeat that was left out.
- Another destination that gets the same text decides for itself.
- A destination remembers at most 1000 texts. When it would remember more, the text it wrote longest ago is forgotten first, and is written again if it comes back.
- The first write of a text after a window in which `N` repeats were left out ends with ` (+N suppressed)`. Nothing is added when `N` is 0.

## What the router says

- `delivered` counts only lines that were written. `route` returns only the destinations that wrote.
- A line that matched a rule but was left out by every destination it went to is not `unmatched`.
- `stats.suppressed` is the number of times a destination left a line out. It is there only when at least one destination has a `suppressFor` above 0; without one the statistics look as they always did, in the router and in the JSON the program prints.
- `close()` of the router closes every destination, and a destination that suppresses first writes one more line for each text that has repeats left out since its last write: the text followed by ` (+N suppressed)`, in the order in which the texts were last written. Those closing lines are not counted in `delivered` and are not suppressed themselves; a file destination flushes them with the rest. A text with no repeat left out gets none.
- After the statistics line the program writes `relay: N lines suppressed` with `io.error` (`relay: 1 line suppressed` for one) when `stats.suppressed` is above 0, and nothing otherwise.
