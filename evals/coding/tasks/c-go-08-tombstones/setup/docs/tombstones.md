# Tombstones

A delete leaves a tombstone: the store remembers for a while that a key was deleted, so that an older write cannot bring it back, and a read can say "deleted" instead of "no such key".

## Setting

- `tombstone_retention` is how long a tombstone is kept. It is the field `TombstoneRetention` of `config.Config`, of type `time.Duration`. It is written like `default_ttl` (`30m`, `2h45m`, `0`; a bare number other than `0` is an error), and its default is `0`: no tombstone is kept.
- A negative value, or one that is not a duration, is a settings error that names `tombstone_retention`. The environment variable is `KVD_TOMBSTONE_RETENTION`, as for the other settings.
- `config.Keys()` and `config.Help()` list the key; `docs/config.md` has a row for it in its table with the default written as `0` in backticks; `kvd.sample.conf` shows it and must still parse.
- A store takes the setting with the option `store.WithTombstoneRetention(d time.Duration)`. With `0` a delete leaves nothing: the key is absent as before, and `Restore` of an older entry takes effect.

## What a tombstone is

- The delete of a live key leaves a tombstone that has the version of that delete. The retention counts from the delete, read from the store's clock: a tombstone made at `T` is in force while the clock is before `T + retention`, and is gone at `T + retention` itself, as an expired entry is gone at its `ExpiresAt`.
- Only the delete of a live key makes a tombstone. `Delete` of a key that is absent, expired or already deleted returns `ErrNotFound`, as it does today, and changes nothing: it makes no tombstone, does not renew the one in force and does not change the version.
- `Get` of a key whose tombstone is in force returns `store.ErrDeleted`. `errors.Is(err, store.ErrNotFound)` is true for it too, so that code that treats a missing key one way keeps working; `errors.Is(err, store.ErrDeleted)` tells it from a key that never existed, has expired, or whose tombstone is gone, which are `ErrNotFound` only.
- A tombstone is not a key: `Keys`, `Len`, `GET /scan` (with its `limit` and `truncated`), the `keys` of `GET /healthz` and a dump do not list or count it. `(*Store).Tombstones() int` returns the number of tombstones in force. `Sweep` removes the tombstones that are gone and counts them in the number it returns.
- The entry that `OnWrite` hands to a hook for a delete carries the tombstone's version and, in `ExpiresAt`, the instant it is gone (zero when the store keeps no tombstone); this is what the log records.
- A write through `Set` replaces a tombstone, as `PUT` and a batch `set` do: the write has a newer version. A compare-and-set treats a deleted key as an absent one.
- A tombstone holds its version. As for any stored entry, `Restore` ignores an entry whose version is not newer than the one stored, so an older write does not bring a deleted key back. A tombstone that is gone holds nothing back: an older entry is taken as if the key had never been deleted.

## What each entry point answers

- `GET /kv/{key}` of a deleted key is `410` with the body `{"error":"deleted"}`, and adds one to `misses` of `/metrics`, as a `404` does. `HEAD` is `410` without a body. A `get` in a batch gets `{"status":410,"error":"deleted"}`.
- A key that never existed, has expired, or whose tombstone is gone is `404` with `{"error":"no such key"}`, in all three entry points, as today.
- `DELETE` of a deleted key is `404` with `{"error":"no such key"}`, and so is a `delete` in a batch (`{"status":404,"error":"no such key"}`), as today. A `PUT` or a batch `set` of a deleted key works as for a key that never existed.

## The log, the restart and the followers

- A delete in the write-ahead log carries in its `ExpiresAt` the instant its tombstone is gone, and zero when none was kept. So the entry that `OnWrite` hands to a hook for a delete has that instant as its `ExpiresAt` (zero when the store keeps no tombstone), not the expiry of the value that was deleted; its `Version` is the version of the delete.
- A store applies a logged delete by that instant alone, never by a retention setting of its own and never by the time of the replay: it keeps a tombstone until the instant, judged by the store's own clock, whether or not it held the key. When the instant is zero, or is not after the store's clock, the key is removed and no tombstone is kept. Whatever it does, the store's version rises to the record's, as for a set record, and a delete older than the entry the store holds for the key is ignored, as today.
- This one rule holds when kvd replays its log at startup, when `replica.Follower.Apply` applies a record, and in `kvctl`.
- In `cmd/kvd`, the function `openStore(cfg config.Config, log *wal.Log, clock store.Clock, logger *slog.Logger) (*store.Store, error)` builds the store of the process: a store with the clock (a nil `clock` is the wall clock) and the retention of `cfg`, into which it replays `log`, and on which it then registers the hook that appends every change to `log` (a failed append is logged to `logger`, and a nil `logger` drops the message). It is new: `run` calls it in place of the code it holds today. Replaying the same log into a process started later, with another `cfg.TombstoneRetention`, gives the same answers as long as the store's clock is the same.

## kvctl

- `stats`, `dump` and `check` take `-now <time>`, an RFC 3339 time such as `2026-03-01T12:00:00Z` (fractions of a second allowed): the instant at which the log is judged, for every expiry and every tombstone. Without it the current time is used. The function `run(args []string, out io.Writer) error` of `cmd/kvctl` keeps its signature. A value that is not a time is an error that names `-now`, and the usage line names the flag.
- The JSON of `stats` has a field `tombstones`, the number of tombstones in force (`admin.Stats.Tombstones`, an `int`). `keys` does not count them; `version` is the highest version in the log, tombstones included; `records` counts every record, as today. `dump` never lists a tombstone, and the number of live keys that `check` prints does not count one.
