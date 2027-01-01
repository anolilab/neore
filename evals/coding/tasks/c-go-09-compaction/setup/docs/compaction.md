# Compacting the write-ahead log

The log only grows: every set and delete is appended and nothing is ever taken out. Compaction rewrites it so that it holds only what is still live, and removes the segments it replaced.
It is an offline operation: `kvctl compact` runs it on a data directory while kvd is stopped. The package `wal` does the work, and tests drive it directly.

## The operation

- `(*Log).Compact(now time.Time) error` compacts the log `l` is open on. `now` is the instant at which entries are judged. The `Log` stays open and usable: `Append` works before, during and after a compaction.
- The log is replaced by a compacted segment followed by the segment that new writes go to: when a compaction has finished, `Segments()` is `2` and the directory holds nothing but segment files (`seg-NNNNNN.log`).
- Compacting a log that is already compacted changes nothing a reader can see.

## What is kept

- The latest version of a key is its record with the highest `Version`, wherever in the log that record is. It is not the last record in file order: replaying a compacted log must apply the highest version too.
- A key is live when its latest version is an `OpSet` that has not expired at `now`. A record expires as `store.Entry.Expired` says: an `ExpiresAt` that is zero never expires, and one that is not after `now` is expired, so a record whose `ExpiresAt` is exactly `now` is dropped and one whose `ExpiresAt` is a nanosecond later is kept.
- The compacted segment holds, for each live key, its latest record exactly as logged (its `Version` and `ExpiresAt` too), once. A key whose latest version is a delete, or has expired, is not in it: it must not come back after a restart, whatever older records of it the log held. Its highest version is not lost for that: `Version()` after a restart is the highest version the log ever held, and the last bullet of this document says how a restart can learn it without the key being there.
- The records of the compacted segment are in ascending order of `Version`, whatever the keys are, so that a follower that reads the log in order and remembers the highest version it applied never skips one.
- The log remembers the highest version it ever held. Whatever the compaction leaves out, a store replayed from the compacted log has the same `Version()` as one replayed from the log before the compaction, and the next write after a restart gets a version above every version the log ever held, the left-out ones included. (A follower may already have applied a version that the compaction left out.)

## Names, order and steps

- The compacted segment takes the name of the oldest segment that it replaces, and replaces that file in one step: at no moment is that file half written. The other segments it replaces are then removed oldest first. The segment that new writes go to is started before anything is read; its index is one above that of the newest segment that existed when the compaction started, and the compaction never reads, rewrites or removes it.
- A file that is being written for the compaction and is not yet a segment is not part of the log: a restart ignores it, `Segments()` does not count it, and the next compaction goes on as if it were not there.
- The compacted segment is complete and flushed to disk before it is put in place, and nothing is removed before it is in place.
- A write made while a compaction is running is not lost and is not changed by it: it is in the log, after the compaction, exactly as if no compaction had run. A compaction does not hold the log's lock while it calls `Options.Fault`, so `Append` may be called from inside it.
- A restart after a failure at any point of a compaction sees exactly the live keys, with the values and versions that the log held before the compaction started: each key once, with its latest version, no expired key, no deleted key, and `Version()` as above. Running the compaction again afterwards succeeds and leaves the result described above.

## The fault hook

`wal.Options` has a new field `Fault func(step string) error`, nil by default. `Compact` calls it at each of these steps, in this order, and when it returns an error `Compact` stops at once and returns that same error value (so `errors.Is` works), leaving the directory as it is at that step:

| step | when | state on disk |
| --- | --- | --- |
| `"rolled"` | once, after the segment for new writes is started | nothing else has changed |
| `"writing"` | after each record of the compacted segment is written, and only when the compacted segment has a record | the compacted segment is not yet a segment |
| `"written"` | once, when the compacted segment is complete and flushed | it is not yet a segment |
| `"installed"` | once, after the compacted segment has replaced the oldest segment | the other replaced segments are still there |
| `"removed"` | after each replaced segment other than the oldest is removed, oldest first | the later ones are still there |

A stopped compaction is what a crash at that step leaves: the test closes the log, opens the directory again and replays it.

## kvctl

- `kvctl compact -wal <dir> [-now <time>]` compacts the log in `<dir>`. `-now` is an RFC 3339 time such as `2026-03-01T12:00:00Z` (fractions of a second allowed); without it the current time is used. A value that is not a time is an error that names `-now`, and the log is not touched.
- It prints one line, `compacted: <k> live keys, <b> segments before, <a> after`, where `<k>` is the number of live keys at `now`, `<b>` the number of segments before the compaction and `<a>` the number after it. It prints nothing else on success.
- The usage text names the command: `usage: kvctl stats|dump|check|compact -wal <dir>`. `stats`, `dump` and `check` work on a compacted log as on any other; the `version` that `stats` reports is the same before and after a compaction.

## The store

- `(*Store).Forget(key, version)` raises the store's version to `version` when that is higher, also when the store does not hold the key. It still removes the key only when the stored entry is not newer than `version`, and still reports whether it removed one.
