package config

import (
	"bufio"
	"fmt"
	"io"
	"strconv"
	"strings"
	"time"
)

// Parse reads a `key = value` file over the defaults. Blank lines and lines starting with # are skipped; an unknown key is an error.
func Parse(r io.Reader) (Config, error) {
	cfg := Default()
	scanner := bufio.NewScanner(r)
	line := 0
	for scanner.Scan() {
		line++
		text := strings.TrimSpace(scanner.Text())
		if text == "" || strings.HasPrefix(text, "#") {
			continue
		}
		key, value, ok := strings.Cut(text, "=")
		if !ok {
			return cfg, fmt.Errorf("config: line %d: expected key = value", line)
		}
		if err := cfg.set(strings.TrimSpace(key), strings.TrimSpace(value)); err != nil {
			return cfg, fmt.Errorf("config: line %d: %w", line, err)
		}
	}
	if err := scanner.Err(); err != nil {
		return cfg, err
	}
	return cfg, cfg.Validate()
}

// set applies one setting by key.
func (c *Config) set(key, value string) error {
	var err error
	switch key {
	case keyListen:
		c.Listen = value
	case keyDataDir:
		c.DataDir = value
	case keyTokensFile:
		c.TokensFile = value
	case keyNamespaces:
		c.Namespaces, err = strconv.ParseBool(value)
	case keyMaxKeysPerOwner:
		c.MaxKeysPerOwner, err = strconv.Atoi(value)
	case keyMaxValueBytes:
		c.MaxValueBytes, err = parseSize(value)
	case keyDefaultTTL:
		c.DefaultTTL, err = parseDuration(value)
	case keyWALDir:
		c.WALDir = value
	case keyWALSync:
		c.WALSync, err = strconv.ParseBool(value)
	case keyWALSegmentSize:
		c.WALSegmentBytes, err = parseSize(value)
	case keyReplicaOf:
		c.ReplicaOf = value
	case keyReplicaBatchSize:
		c.ReplicaBatchSize, err = parseSize(value)
	case keyRateLimit:
		c.RateLimit, err = strconv.ParseFloat(value, 64)
	case keyRateBurst:
		c.RateBurst, err = strconv.Atoi(value)
	case keyLogLevel:
		c.LogLevel = value
	default:
		return fmt.Errorf("unknown key %q", key)
	}
	if err != nil {
		return fmt.Errorf("%s: %w", key, err)
	}
	return nil
}

// parseSize reads a size such as "64KiB", "2mib" or "1048576". Suffixes are case-insensitive; KiB, MiB and GiB are binary, KB, MB and GB decimal.
func parseSize(text string) (int64, error) {
	text = strings.ToLower(strings.TrimSpace(text))
	factor := int64(1)
	for _, unit := range []struct {
		suffix string
		factor int64
	}{{"kib", 1 << 10}, {"mib", 1 << 20}, {"gib", 1 << 30}, {"kb", 1000}, {"mb", 1000 * 1000}, {"gb", 1000 * 1000 * 1000}, {"k", 1000}, {"m", 1000 * 1000}, {"g", 1000 * 1000 * 1000}, {"b", 1}} {
		if strings.HasSuffix(text, unit.suffix) {
			text = strings.TrimSpace(strings.TrimSuffix(text, unit.suffix))
			factor = unit.factor
			break
		}
	}
	n, err := strconv.ParseInt(text, 10, 64)
	if err != nil || n < 0 {
		return 0, fmt.Errorf("%q is not a size", text)
	}
	return n * factor, nil
}

// parseDuration reads "30m", "2h45m" or "0".
func parseDuration(text string) (time.Duration, error) {
	if text == "0" {
		return 0, nil
	}
	d, err := time.ParseDuration(text)
	if err != nil || d < 0 {
		return 0, fmt.Errorf("%q is not a duration", text)
	}
	return d, nil
}
