// Package config reads kvd's settings from a `key = value` file and from KVD_* environment variables.
package config

import (
	"errors"
	"fmt"
	"time"
)

// Config holds every setting of a kvd process.
type Config struct {
	Listen           string
	DataDir          string
	WALDir           string
	WALSync          bool
	WALSegmentBytes  int64
	MaxValueBytes    int64
	DefaultTTL       time.Duration
	TokensFile       string
	Namespaces       bool
	MaxKeysPerOwner  int
	ReplicaOf        string
	ReplicaBatchSize int64
	RateLimit        float64
	RateBurst        int
	LogLevel         string
}

// Default returns the settings of a process with nothing configured.
func Default() Config {
	return Config{
		Listen:           "127.0.0.1:7070",
		DataDir:          "data",
		WALDir:           "data/wal",
		WALSync:          true,
		WALSegmentBytes:  64 << 20,
		MaxValueBytes:    1 << 20,
		DefaultTTL:       0,
		TokensFile:       "",
		Namespaces:       false,
		MaxKeysPerOwner:  0,
		ReplicaOf:        "",
		ReplicaBatchSize: 256 << 10,
		RateLimit:        100,
		RateBurst:        200,
		LogLevel:         "info",
	}
}

// Validate reports the first setting that cannot be used.
func (c Config) Validate() error {
	switch {
	case c.Listen == "":
		return errors.New("config: listen must not be empty")
	case c.WALSegmentBytes < 4096:
		return fmt.Errorf("config: %s must be at least 4096 bytes", keyWALSegmentSize)
	case c.MaxValueBytes < 1:
		return fmt.Errorf("config: %s must be positive", keyMaxValueBytes)
	case c.MaxValueBytes > c.WALSegmentBytes:
		return fmt.Errorf("config: %s must not exceed %s", keyMaxValueBytes, keyWALSegmentSize)
	case c.Namespaces && c.TokensFile == "":
		return fmt.Errorf("config: %s needs %s: without tokens there is no owner to confine", keyNamespaces, keyTokensFile)
	case c.MaxKeysPerOwner < 0:
		return fmt.Errorf("config: %s must not be negative", keyMaxKeysPerOwner)
	case c.RateLimit < 0 || c.RateBurst < 0:
		return errors.New("config: the rate limit and burst must not be negative")
	case c.LogLevel != "debug" && c.LogLevel != "info" && c.LogLevel != "warn" && c.LogLevel != "error":
		return fmt.Errorf("config: log_level %q is not debug, info, warn or error", c.LogLevel)
	}
	return nil
}
