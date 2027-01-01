package main

import (
	"bytes"
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"

	"kvd.example/kvd/internal/wal"
)

var (
	hiddenFar  = time.Date(2099, 1, 1, 0, 0, 0, 0, time.UTC)
	hiddenPast = time.Date(2000, 1, 1, 0, 0, 0, 0, time.UTC)
)

// hiddenLog writes a log of six segments: the live keys at 2026-03-01 are a (version 3) and d (5); c has expired, b is deleted, and the highest version, 7, is an expired one.
// a has no expiry and d is live until 2099.
func hiddenLog(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	l, err := wal.Open(dir, wal.Options{SegmentBytes: 64, Sync: false})
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	pad := strings.Repeat(".", 48)
	for _, r := range []wal.Record{
		{Op: wal.OpSet, Key: "a", Value: []byte("one" + pad), Version: 1},
		{Op: wal.OpSet, Key: "b", Value: []byte("two" + pad), Version: 2},
		{Op: wal.OpSet, Key: "a", Value: []byte("three" + pad), Version: 3},
		{Op: wal.OpSet, Key: "c", Value: []byte("old" + pad), Version: 4, ExpiresAt: hiddenPast},
		{Op: wal.OpSet, Key: "d", Value: []byte("far" + pad), Version: 5, ExpiresAt: hiddenFar},
		{Op: wal.OpDelete, Key: "b", Version: 6},
		{Op: wal.OpSet, Key: "e", Value: []byte("old" + pad), Version: 7, ExpiresAt: hiddenPast},
	} {
		if err := l.Append(r); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

func hiddenRun(t *testing.T, args ...string) string {
	t.Helper()
	var out bytes.Buffer
	if err := run(args, &out); err != nil {
		t.Fatalf("kvctl %v: %v", args, err)
	}
	return out.String()
}

func hiddenStats(t *testing.T, dir string) map[string]any {
	t.Helper()
	var stats map[string]any
	if err := json.Unmarshal([]byte(hiddenRun(t, "stats", "-wal", dir)), &stats); err != nil {
		t.Fatal(err)
	}
	return stats
}

func TestHiddenKvctlCompactReportsAndKeepsTheVersion(t *testing.T) {
	dir := hiddenLog(t)
	before := hiddenStats(t, dir)
	dumpBefore := hiddenRun(t, "dump", "-wal", dir)

	got := hiddenRun(t, "compact", "-wal", dir, "-now", "2026-03-01T12:00:00Z")
	if got != "compacted: 2 live keys, 7 segments before, 2 after\n" {
		t.Fatalf("kvctl compact printed %q", got)
	}
	after := hiddenStats(t, dir)
	if after["version"] != before["version"] || before["version"] != float64(7) {
		t.Fatalf("stats version before %v, after %v; want 7 both times", before["version"], after["version"])
	}
	if after["keys"] != before["keys"] {
		t.Fatalf("stats keys before %v, after %v", before["keys"], after["keys"])
	}
	if dump := hiddenRun(t, "dump", "-wal", dir); dump != dumpBefore {
		t.Fatalf("dump after the compaction\n%s\nwant\n%s", dump, dumpBefore)
	}
	if check := hiddenRun(t, "check", "-wal", dir); !strings.HasSuffix(check, ", 2 live keys\n") {
		t.Fatalf("check printed %q", check)
	}
}

func TestHiddenKvctlCompactJudgesAtTheInstantGiven(t *testing.T) {
	dir := hiddenLog(t)
	got := hiddenRun(t, "compact", "-wal", dir, "-now", "2100-01-01T00:00:00.5Z")
	if got != "compacted: 1 live keys, 7 segments before, 2 after\n" {
		t.Fatalf("kvctl compact at a time when d has expired printed %q", got)
	}
	if dump := hiddenRun(t, "dump", "-wal", dir); strings.Count(dump, "\n") != 1 || !strings.HasPrefix(dump, `{"key":"a"`) {
		t.Fatalf("dump after the compaction printed %q; want a alone", dump)
	}
	if v := hiddenStats(t, dir)["version"]; v != float64(7) {
		t.Fatalf("stats version after the compaction = %v; want 7", v)
	}
}

func TestHiddenKvctlCompactRejectsABadNowAndTouchesNothing(t *testing.T) {
	dir := hiddenLog(t)
	names := func() string {
		entries, err := os.ReadDir(dir)
		if err != nil {
			t.Fatal(err)
		}
		var names []string
		for _, e := range entries {
			names = append(names, e.Name())
		}
		return strings.Join(names, " ")
	}
	before := names()
	for _, bad := range []string{"tomorrow", "2026-03-01", "2026-03-01 12:00:00"} {
		var out bytes.Buffer
		err := run([]string{"compact", "-wal", dir, "-now", bad}, &out)
		if err == nil || !strings.Contains(err.Error(), "-now") {
			t.Errorf("-now %q: err = %v; want an error that names -now", bad, err)
		}
	}
	if after := names(); after != before {
		t.Fatalf("a refused compaction changed the directory: %q, was %q", after, before)
	}
}

func TestHiddenKvctlUsageNamesCompact(t *testing.T) {
	err := run(nil, &bytes.Buffer{})
	if err == nil || !strings.Contains(err.Error(), "usage: kvctl stats|dump|check|compact -wal <dir>") {
		t.Fatalf("kvctl with no arguments = %v", err)
	}
}
