# kvd

A small key-value server: versioned entries with expiry, a segmented write-ahead log, an HTTP API, token authentication, a per-client rate limiter
and a log-shipping follower. `kvctl` inspects a data directory offline.

```text
cmd/kvd         the server
cmd/kvctl       offline stats, dump and check
internal/store  the in-memory map
internal/wal    the write-ahead log (framing from the vendored wirefmt library)
internal/config settings: file, environment, defaults
internal/server the HTTP API (see the package comment for the routes)
internal/auth, internal/limiter, internal/metrics, internal/replica, internal/admin
docs/config.md  every setting
```

Build and test offline: `go build ./... && go vet ./... && go test ./...` (dependencies are vendored; do not edit `vendor/`).
