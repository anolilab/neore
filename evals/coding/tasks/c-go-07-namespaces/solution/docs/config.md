# Settings

kvd reads `key = value` lines from the file named by `-config`. Blank lines and lines that start with `#` are ignored.
Every key can also be set in the environment as `KVD_` followed by the key in capitals (`KVD_RATE_BURST`); the environment wins over the file.
An unknown key stops the start.

| Key | Default | Meaning |
| --- | --- | --- |
| `listen` | `127.0.0.1:7070` | address the HTTP server listens on |
| `data_dir` | `data` | directory for snapshots |
| `tokens_file` | empty | file with one API token per line; empty disables authentication |
| `namespaces` | `false` | confine each token's owner to its own keys; needs `tokens_file` (see `access.md`) |
| `max_keys_per_owner` | `0` | most live keys one confined owner may have; `0` means no limit (see `access.md`) |
| `max_value_bytes` | `1MiB` | largest accepted value |
| `default_ttl` | `0` | expiry given to a value written without one; `0` means never |
| `wal_dir` | `data/wal` | directory of the write-ahead log |
| `wal_sync` | `true` | flush the write-ahead log on every write; set `false` to trade durability for speed |
| `wal_segment_size` | `64MiB` | size at which the write-ahead log starts a new segment |
| `replica_of` | empty | address of a primary to follow |
| `replica_batch_size` | `256KiB` | bytes a follower asks for in one sync request |
| `rate_limit` | `100` | requests per second per client; `0` disables the limiter |
| `rate_burst` | `200` | requests a client may send at once |
| `log_level` | `info` | `debug`, `info`, `warn` or `error` |

## Sizes

`max_value_bytes`, `wal_segment_size` and `replica_batch_size` take a size: a number of bytes, or a number with a suffix.
Suffixes are not case-sensitive: `KiB`, `MiB` and `GiB` are binary (1 KiB is 1024 bytes), `KB`, `MB` and `GB` decimal, `K`, `M` and `G` decimal too.

## Durability

With `wal_sync = true` a write is acknowledged only after the log is flushed. On a machine with a battery-backed cache you can set it to `false`
(or `KVD_WAL_SYNC=false`) and accept that the last writes before a crash may be lost.
