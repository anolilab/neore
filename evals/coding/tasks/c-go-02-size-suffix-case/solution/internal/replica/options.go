// Package replica keeps a follower store in step with a primary by applying the primary's log records.
package replica

import (
	"fmt"
	"strconv"
	"strings"
)

// Options configure a follower.
type Options struct {
	// BatchBytes is how much log a follower asks for in one request.
	BatchBytes int64
}

// DefaultOptions are the settings of a follower with nothing configured.
func DefaultOptions() Options { return Options{BatchBytes: 256 << 10} }

// ParseBatchSize reads a batch size such as "256KiB", "1mib" or "65536": suffixes are case-insensitive, KiB and MiB are binary, KB and MB decimal.
func ParseBatchSize(text string) (int64, error) {
	text = strings.ToLower(strings.TrimSpace(text))
	factor := int64(1)
	for _, unit := range []struct {
		suffix string
		factor int64
	}{{"kib", 1 << 10}, {"mib", 1 << 20}, {"kb", 1000}, {"mb", 1000 * 1000}, {"k", 1000}, {"m", 1000 * 1000}, {"b", 1}} {
		if strings.HasSuffix(text, unit.suffix) {
			text = strings.TrimSpace(strings.TrimSuffix(text, unit.suffix))
			factor = unit.factor
			break
		}
	}
	n, err := strconv.ParseInt(text, 10, 64)
	if err != nil || n <= 0 {
		return 0, fmt.Errorf("replica: batch size %q is not a positive size", text)
	}
	return n * factor, nil
}
