package config

import (
	"strings"
	"testing"
)

func TestHiddenSizeSuffixesIgnoreCase(t *testing.T) {
	cases := map[string]int64{
		"64KiB": 64 << 10, "64KIB": 64 << 10, "64kib": 64 << 10, "64kIb": 64 << 10,
		"2MiB": 2 << 20, "2Mib": 2 << 20, "1GiB": 1 << 30,
		"5KB": 5000, "5Kb": 5000, "5kB": 5000, "3MB": 3_000_000, "2GB": 2_000_000_000,
		"7K": 7000, "7M": 7_000_000, "9G": 9_000_000_000, "12B": 12, "8 KiB": 8 << 10, "  16MiB ": 16 << 20, "4096": 4096,
	}
	for text, want := range cases {
		got, err := parseSize(text)
		if err != nil || got != want {
			t.Errorf("parseSize(%q) = %d, %v; want %d", text, got, err, want)
		}
	}
}

func TestHiddenSettingsFileAcceptsMixedCaseSizes(t *testing.T) {
	cfg, err := Parse(strings.NewReader("wal_segment_size = 8MiB\nmax_value_bytes = 64KiB\nreplica_batch_size = 512Kib\n"))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.WALSegmentBytes != 8<<20 || cfg.MaxValueBytes != 64<<10 || cfg.ReplicaBatchSize != 512<<10 {
		t.Fatalf("sizes = %d %d %d", cfg.WALSegmentBytes, cfg.MaxValueBytes, cfg.ReplicaBatchSize)
	}
}

func TestHiddenEnvironmentAcceptsMixedCaseSizes(t *testing.T) {
	env := map[string]string{"KVD_MAX_VALUE_BYTES": "32KiB", "KVD_REPLICA_BATCH_SIZE": "1MiB"}
	cfg, err := Default().ApplyEnv(func(name string) (string, bool) { v, ok := env[name]; return v, ok })
	if err != nil || cfg.MaxValueBytes != 32<<10 || cfg.ReplicaBatchSize != 1<<20 {
		t.Fatalf("config = %+v, %v", cfg, err)
	}
}

func TestHiddenBadSizesStillRefused(t *testing.T) {
	for _, text := range []string{"", "KiB", "-4KiB", "12 parsecs", "1.5MiB"} {
		if _, err := parseSize(text); err == nil {
			t.Errorf("parseSize(%q) accepted a bad size", text)
		}
	}
}
