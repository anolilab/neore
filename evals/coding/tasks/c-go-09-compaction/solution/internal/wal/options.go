package wal

import (
	"fmt"
	"strconv"
	"strings"
)

// Options configure a log.
type Options struct {
	// SegmentBytes is the size after which the log starts a new segment.
	SegmentBytes int64
	// Sync makes every append wait for the file to be flushed.
	Sync bool
	// Fault, when set, is called by Compact at each of its steps; an error it returns stops the compaction there. It is for tests.
	Fault func(step string) error
}

// DefaultOptions are the settings of a log with nothing configured.
func DefaultOptions() Options {
	return Options{SegmentBytes: 64 << 20, Sync: true}
}

// ParseSegmentSize reads a segment size such as "64MiB", "512KiB" or "1048576".
// The suffixes are binary (1 KiB is 1024 bytes); "KB" and "MB" are decimal.
func ParseSegmentSize(text string) (int64, error) {
	text = strings.TrimSpace(strings.ToLower(text))
	multipliers := []struct {
		suffix string
		factor int64
	}{{"kib", 1 << 10}, {"mib", 1 << 20}, {"gib", 1 << 30}, {"kb", 1000}, {"mb", 1000 * 1000}, {"gb", 1000 * 1000 * 1000}, {"k", 1000}, {"m", 1000 * 1000}, {"g", 1000 * 1000 * 1000}, {"b", 1}}
	factor := int64(1)
	for _, m := range multipliers {
		if strings.HasSuffix(text, m.suffix) {
			text = strings.TrimSuffix(text, m.suffix)
			factor = m.factor
			break
		}
	}
	n, err := strconv.ParseInt(strings.TrimSpace(text), 10, 64)
	if err != nil || n <= 0 {
		return 0, fmt.Errorf("wal: segment size %q is not a positive size", text)
	}
	return n * factor, nil
}
