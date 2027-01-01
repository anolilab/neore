package config

import (
	"os"
	"strings"
	"testing"
	"time"
)

func TestHiddenTombstoneRetentionIsASetting(t *testing.T) {
	if Default().TombstoneRetention != 0 {
		t.Fatal("tombstones are kept by default")
	}
	cfg, err := Parse(strings.NewReader("tombstone_retention = 2h45m\n"))
	if err != nil || cfg.TombstoneRetention != 2*time.Hour+45*time.Minute {
		t.Fatalf("Parse = %+v, %v", cfg, err)
	}
	cfg, err = Parse(strings.NewReader("tombstone_retention = 0\n"))
	if err != nil || cfg.TombstoneRetention != 0 {
		t.Fatalf("Parse = %+v, %v", cfg, err)
	}
	env := map[string]string{"KVD_TOMBSTONE_RETENTION": "30m"}
	cfg, err = Default().ApplyEnv(func(name string) (string, bool) { v, ok := env[name]; return v, ok })
	if err != nil || cfg.TombstoneRetention != 30*time.Minute {
		t.Fatalf("ApplyEnv = %+v, %v", cfg, err)
	}
	for _, text := range []string{"tombstone_retention = -5m\n", "tombstone_retention = soon\n", "tombstone_retention = 10\n"} {
		if _, err := Parse(strings.NewReader(text)); err == nil || !strings.Contains(err.Error(), "tombstone_retention") {
			t.Fatalf("Parse(%q) = %v, want an error naming the key", text, err)
		}
	}
}

func TestHiddenTombstoneRetentionIsListedDocumentedAndSampled(t *testing.T) {
	found := false
	for _, key := range Keys() {
		found = found || key == "tombstone_retention"
	}
	if !found || Help()["tombstone_retention"] == "" {
		t.Fatalf("Keys = %v, help %q", Keys(), Help()["tombstone_retention"])
	}
	doc, err := os.ReadFile("../../docs/config.md")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(doc), "| `tombstone_retention` | `0` |") {
		t.Fatal("docs/config.md has no row for tombstone_retention with its default")
	}
	sample, err := os.ReadFile("../../kvd.sample.conf")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(sample), "tombstone_retention") {
		t.Fatal("kvd.sample.conf does not show the setting")
	}
	if _, err := Parse(strings.NewReader(string(sample))); err != nil {
		t.Fatalf("the sample no longer parses: %v", err)
	}
}
