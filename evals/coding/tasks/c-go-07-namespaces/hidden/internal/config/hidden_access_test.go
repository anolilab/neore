package config

import (
	"os"
	"strings"
	"testing"
)

func TestHiddenNamespacesIsASetting(t *testing.T) {
	if Default().Namespaces {
		t.Fatal("namespaces is on by default")
	}
	cfg, err := Parse(strings.NewReader("tokens_file = tokens.txt\nnamespaces = true\n"))
	if err != nil || !cfg.Namespaces {
		t.Fatalf("Parse = %+v, %v", cfg, err)
	}
	cfg, err = Parse(strings.NewReader("namespaces = false\n"))
	if err != nil || cfg.Namespaces {
		t.Fatalf("Parse = %+v, %v", cfg, err)
	}
	if _, err := Parse(strings.NewReader("tokens_file = t\nnamespaces = sometimes\n")); err == nil || !strings.Contains(err.Error(), "namespaces") {
		t.Fatalf("a value that is not a boolean: %v", err)
	}
}

func TestHiddenNamespacesCanBeSetInTheEnvironment(t *testing.T) {
	env := map[string]string{"KVD_NAMESPACES": "true", "KVD_TOKENS_FILE": "tokens.txt"}
	cfg, err := Default().ApplyEnv(func(name string) (string, bool) { v, ok := env[name]; return v, ok })
	if err != nil || !cfg.Namespaces {
		t.Fatalf("ApplyEnv = %+v, %v", cfg, err)
	}
}

func TestHiddenNamespacesNeedTokens(t *testing.T) {
	_, err := Parse(strings.NewReader("namespaces = true\n"))
	if err == nil || !strings.Contains(err.Error(), "namespaces") || !strings.Contains(err.Error(), "tokens_file") {
		t.Fatalf("Parse = %v, want an error naming both settings", err)
	}
	cfg := Default()
	cfg.Namespaces = true
	if err := cfg.Validate(); err == nil {
		t.Fatal("Validate accepted namespaces without tokens")
	}
	cfg.TokensFile = "tokens.txt"
	if err := cfg.Validate(); err != nil {
		t.Fatal(err)
	}
}

func TestHiddenNamespacesIsListedAndDescribed(t *testing.T) {
	found := false
	for _, key := range Keys() {
		found = found || key == "namespaces"
	}
	if !found || Help()["namespaces"] == "" {
		t.Fatalf("Keys = %v, help %q", Keys(), Help()["namespaces"])
	}
}

func TestHiddenTheDocumentsAndTheSampleListIt(t *testing.T) {
	doc, err := os.ReadFile("../../docs/config.md")
	if err != nil {
		t.Fatal(err)
	}
	row := ""
	for _, line := range strings.Split(string(doc), "\n") {
		if strings.HasPrefix(line, "| `namespaces` |") {
			row = line
		}
	}
	if row == "" || !strings.Contains(row, "`false`") {
		t.Fatalf("docs/config.md has no row for namespaces with its default: %q", row)
	}
	sample, err := os.ReadFile("../../kvd.sample.conf")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(sample), "namespaces") {
		t.Fatal("kvd.sample.conf does not show the setting")
	}
	if _, err := Parse(strings.NewReader(string(sample))); err != nil {
		t.Fatalf("the sample no longer parses: %v", err)
	}
}

func TestHiddenMaxKeysPerOwnerIsASetting(t *testing.T) {
	if Default().MaxKeysPerOwner != 0 {
		t.Fatal("the quota is on by default")
	}
	cfg, err := Parse(strings.NewReader("max_keys_per_owner = 25\n"))
	if err != nil || cfg.MaxKeysPerOwner != 25 {
		t.Fatalf("Parse = %+v, %v", cfg, err)
	}
	env := map[string]string{"KVD_MAX_KEYS_PER_OWNER": "7"}
	cfg, err = Default().ApplyEnv(func(name string) (string, bool) { v, ok := env[name]; return v, ok })
	if err != nil || cfg.MaxKeysPerOwner != 7 {
		t.Fatalf("ApplyEnv = %+v, %v", cfg, err)
	}
	for _, text := range []string{"max_keys_per_owner = -1\n", "max_keys_per_owner = many\n", "max_keys_per_owner = 1.5\n"} {
		if _, err := Parse(strings.NewReader(text)); err == nil || !strings.Contains(err.Error(), "max_keys_per_owner") {
			t.Fatalf("Parse(%q) = %v, want an error naming the key", text, err)
		}
	}
	found := false
	for _, key := range Keys() {
		found = found || key == "max_keys_per_owner"
	}
	if !found || Help()["max_keys_per_owner"] == "" {
		t.Fatal("the key is not listed or has no help")
	}
}

func TestHiddenTheDocumentAndTheSampleListTheQuota(t *testing.T) {
	doc, err := os.ReadFile("../../docs/config.md")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(doc), "| `max_keys_per_owner` | `0` |") {
		t.Fatal("docs/config.md has no row for max_keys_per_owner with its default")
	}
	sample, err := os.ReadFile("../../kvd.sample.conf")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(sample), "max_keys_per_owner") {
		t.Fatal("kvd.sample.conf does not show the setting")
	}
}
