package config

// Every key the file and the environment accept. The write-ahead-log keys share a prefix, built here once.
const (
	keyListen             = "listen"
	keyDataDir            = "data_dir"
	keyTokensFile         = "tokens_file"
	keyMaxValueBytes      = "max_value_bytes"
	keyDefaultTTL         = "default_ttl"
	keyTombstoneRetention = "tombstone_retention"
	keyReplicaOf          = "replica_of"
	keyReplicaBatchSize   = "replica_batch_size"
	keyRateLimit          = "rate_limit"
	keyRateBurst          = "rate_burst"
	keyLogLevel           = "log_level"
)

const walPrefix = "wal"

// walKey builds the name of a write-ahead-log setting: walKey("dir") is the directory key.
func walKey(name string) string { return walPrefix + "_" + name }

var (
	keyWALDir         = walKey("dir")
	keyWALSync        = walKey("sync")
	keyWALSegmentSize = walKey("segment_size")
)

// Keys lists every key in the order the help text and the documentation show them.
func Keys() []string {
	return []string{
		keyListen, keyDataDir, keyTokensFile, keyMaxValueBytes, keyDefaultTTL, keyTombstoneRetention,
		keyWALDir, keyWALSync, keyWALSegmentSize,
		keyReplicaOf, keyReplicaBatchSize, keyRateLimit, keyRateBurst, keyLogLevel,
	}
}

// Help describes each key in one line, for `kvd -h`.
func Help() map[string]string {
	return map[string]string{
		keyListen:             "address the HTTP server listens on",
		keyDataDir:            "directory for snapshots",
		keyTokensFile:         "file with one API token per line; empty disables authentication",
		keyMaxValueBytes:      "largest accepted value, e.g. 64KiB",
		keyDefaultTTL:         "expiry given to a value written without one, e.g. 30m; 0 means never",
		keyTombstoneRetention: "how long a deleted key is remembered, so that an older write cannot bring it back, e.g. 10m; 0 keeps nothing",
		keyWALDir:             "directory of the write-ahead log",
		keyWALSync:            "flush the write-ahead log on every write (true or false)",
		keyWALSegmentSize:     "size at which the write-ahead log starts a new segment, e.g. 64MiB",
		keyReplicaOf:          "address of a primary to follow; empty runs as a primary",
		keyReplicaBatchSize:   "bytes a follower asks for in one sync request, e.g. 256KiB",
		keyRateLimit:          "requests per second allowed per client; 0 disables the limiter",
		keyRateBurst:          "requests a client may send at once",
		keyLogLevel:           "debug, info, warn or error",
	}
}
