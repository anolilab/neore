package config

import (
	"strings"
	"testing"
	"time"
)

func TestDefaultsAreValid(t *testing.T) {
	if err := Default().Validate(); err != nil {
		t.Fatal(err)
	}
}

func TestParseFile(t *testing.T) {
	cfg, err := Parse(strings.NewReader(`
# a comment
listen = 0.0.0.0:9000
wal_fsync = false
wal_segment_size = 8mib
max_value_bytes = 2048
default_ttl = 90m
rate_limit = 12.5
rate_burst = 30
log_level = debug
`))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Listen != "0.0.0.0:9000" || cfg.WALSync || cfg.WALSegmentBytes != 8<<20 || cfg.MaxValueBytes != 2048 {
		t.Fatalf("unexpected config %+v", cfg)
	}
	if cfg.DefaultTTL != 90*time.Minute || cfg.RateLimit != 12.5 || cfg.RateBurst != 30 || cfg.LogLevel != "debug" {
		t.Fatalf("unexpected config %+v", cfg)
	}
}

func TestParseErrors(t *testing.T) {
	cases := map[string]string{
		"nonsense":              "expected key = value",
		"colour = red":          `unknown key "colour"`,
		"wal_fsync = maybe":     "wal_fsync",
		"max_value_bytes = ten": "max_value_bytes",
		"log_level = loud":      "log_level",
		"default_ttl = -5m":     "default_ttl",
	}
	for text, want := range cases {
		_, err := Parse(strings.NewReader(text))
		if err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("Parse(%q) error = %v, want one containing %q", text, err, want)
		}
	}
}

func TestSizeUnits(t *testing.T) {
	for text, want := range map[string]int64{"10": 10, "3kb": 3000, "3kib": 3072, "1mib": 1 << 20, "2gb": 2_000_000_000} {
		if got, err := parseSize(text); err != nil || got != want {
			t.Errorf("parseSize(%q) = %d, %v; want %d", text, got, err, want)
		}
	}
}

func TestEnvOverrides(t *testing.T) {
	env := map[string]string{"KVD_LISTEN": ":1234", "KVD_RATE_BURST": "5"}
	cfg, err := Default().ApplyEnv(func(name string) (string, bool) { v, ok := env[name]; return v, ok })
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Listen != ":1234" || cfg.RateBurst != 5 {
		t.Fatalf("unexpected config %+v", cfg)
	}
}

func TestEveryKeyHasHelp(t *testing.T) {
	help := Help()
	for _, key := range Keys() {
		if help[key] == "" {
			t.Errorf("key %s has no help text", key)
		}
	}
}

func TestValidateRelations(t *testing.T) {
	cfg := Default()
	cfg.MaxValueBytes = cfg.WALSegmentBytes + 1
	if err := cfg.Validate(); err == nil || !strings.Contains(err.Error(), "must not exceed") {
		t.Fatalf("Validate = %v", err)
	}
}
