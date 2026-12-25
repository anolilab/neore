package config

import (
	"os"
	"strings"
	"testing"
)

func TestHiddenNewKeyIsAccepted(t *testing.T) {
	cfg, err := Parse(strings.NewReader("wal_fsync = false\n"))
	if err != nil || cfg.WALSync {
		t.Fatalf("Parse = %+v, %v", cfg, err)
	}
	if !Default().WALSync {
		t.Fatal("the default must stay on")
	}
}

func TestHiddenOldKeyIsRefusedWithItsNewName(t *testing.T) {
	_, err := Parse(strings.NewReader("wal_sync = false\n"))
	want := `unknown key "wal_sync" (renamed to "wal_fsync")`
	if err == nil || !strings.Contains(err.Error(), want) {
		t.Fatalf("error = %v, want one containing %s", err, want)
	}
}

func TestHiddenEnvironmentNames(t *testing.T) {
	if got := EnvName("wal_fsync"); got != "KVD_WAL_FSYNC" {
		t.Fatalf("EnvName = %q", got)
	}
	env := map[string]string{"KVD_WAL_FSYNC": "false"}
	cfg, err := Default().ApplyEnv(func(name string) (string, bool) { v, ok := env[name]; return v, ok })
	if err != nil || cfg.WALSync {
		t.Fatalf("KVD_WAL_FSYNC = false gave %+v, %v", cfg, err)
	}
	old := map[string]string{"KVD_WAL_SYNC": "false"}
	cfg, err = Default().ApplyEnv(func(name string) (string, bool) { v, ok := old[name]; return v, ok })
	if err != nil || !cfg.WALSync {
		t.Fatalf("KVD_WAL_SYNC must be ignored: %+v, %v", cfg, err)
	}
}

func TestHiddenKeysAndHelp(t *testing.T) {
	keys := strings.Join(Keys(), " ")
	if !strings.Contains(keys, "wal_fsync") || strings.Contains(keys, "wal_sync") {
		t.Fatalf("Keys = %s", keys)
	}
	help := Help()
	if help["wal_fsync"] == "" {
		t.Fatal("wal_fsync has no help text")
	}
	if _, old := help["wal_sync"]; old {
		t.Fatal("the old key still has help text")
	}
}

func TestHiddenSampleFileMatchesTheKey(t *testing.T) {
	text, err := os.ReadFile("../../kvd.sample.conf")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(text), "wal_sync") || !strings.Contains(string(text), "wal_fsync = true") {
		t.Fatalf("the sample file names the wrong key:\n%s", text)
	}
	if _, err := Parse(strings.NewReader(string(text))); err != nil {
		t.Fatalf("the sample file no longer parses: %v", err)
	}
}

func TestHiddenDocumentationMatchesTheKey(t *testing.T) {
	text, err := os.ReadFile("../../docs/config.md")
	if err != nil {
		t.Fatal(err)
	}
	doc := string(text)
	if strings.Contains(doc, "wal_sync") || strings.Contains(doc, "WAL_SYNC") {
		t.Fatal("the documentation still names the old key or its environment variable")
	}
	for _, want := range []string{"`wal_fsync`", "wal_fsync = true", "KVD_WAL_FSYNC"} {
		if !strings.Contains(doc, want) {
			t.Errorf("the documentation lacks %s", want)
		}
	}
}
