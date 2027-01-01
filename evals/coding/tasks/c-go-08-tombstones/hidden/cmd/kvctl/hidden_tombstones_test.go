package main

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"kvd.example/kvd/internal/wal"
)

var hiddenStart = time.Date(2026, 3, 1, 12, 0, 0, 0, time.UTC)

func hiddenDir(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	log, err := wal.Open(dir, wal.Options{SegmentBytes: 4096})
	if err != nil {
		t.Fatal(err)
	}
	defer log.Close()
	for _, r := range []wal.Record{
		{Op: wal.OpSet, Key: "a", Value: []byte("one"), Version: 1},
		{Op: wal.OpSet, Key: "b", Value: []byte("two"), Version: 2},
		{Op: wal.OpSet, Key: "c", Value: []byte("three"), Version: 3, ExpiresAt: hiddenStart.Add(time.Hour)},
		{Op: wal.OpDelete, Key: "b", Version: 4, ExpiresAt: hiddenStart.Add(10 * time.Minute)},
		{Op: wal.OpSet, Key: "x", Value: []byte("gone"), Version: 5},
		{Op: wal.OpDelete, Key: "x", Version: 6},
	} {
		if err := log.Append(r); err != nil {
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

func hiddenStats(t *testing.T, dir, now string) map[string]any {
	t.Helper()
	var got map[string]any
	if err := json.Unmarshal([]byte(hiddenRun(t, "stats", "-wal", dir, "-now", now)), &got); err != nil {
		t.Fatal(err)
	}
	return got
}

func TestHiddenStatsCountsTombstonesInForceAtTheInstantGiven(t *testing.T) {
	dir := hiddenDir(t)
	for _, c := range []struct {
		after            time.Duration
		keys, tombstones float64
	}{
		{9 * time.Minute, 2, 1},
		{10*time.Minute - time.Nanosecond, 2, 1},
		{10 * time.Minute, 2, 0},
		{2 * time.Hour, 1, 0},
	} {
		got := hiddenStats(t, dir, hiddenStart.Add(c.after).Format(time.RFC3339Nano))
		if got["keys"] != c.keys || got["tombstones"] != c.tombstones || got["version"] != float64(6) || got["records"] != float64(6) {
			t.Fatalf("stats %v after the delete = %v, want keys %v, tombstones %v, version 6, records 6", c.after, got, c.keys, c.tombstones)
		}
	}
}

func TestHiddenDumpAndCheckDoNotListATombstone(t *testing.T) {
	dir := hiddenDir(t)
	now := hiddenStart.Add(time.Minute).Format(time.RFC3339)
	lines := strings.Split(strings.TrimSpace(hiddenRun(t, "dump", "-wal", dir, "-now", now)), "\n")
	if len(lines) != 2 || !strings.Contains(lines[0], `"key":"a"`) || !strings.Contains(lines[1], `"key":"c"`) {
		t.Fatalf("dump = %q, want the keys a and c", lines)
	}
	if got := hiddenRun(t, "check", "-wal", dir, "-now", now); got != "ok: 6 records, 2 live keys\n" {
		t.Fatalf("check = %q", got)
	}
	// a dump of the log once the tombstone of b is gone and c has expired
	later := hiddenStart.Add(2 * time.Hour).Format(time.RFC3339)
	if got := hiddenRun(t, "dump", "-wal", dir, "-now", later); strings.Count(got, "\n") != 1 || !strings.Contains(got, `"key":"a"`) {
		t.Fatalf("dump two hours on = %q, want only a", got)
	}
}

func TestHiddenTheInstantOfKvctlIsRFC3339(t *testing.T) {
	var out bytes.Buffer
	if err := run([]string{"check", "-wal", t.TempDir(), "-now", "2026-03-01T12:00:00.5Z"}, &out); err != nil || out.String() != "ok: 0 records, 0 live keys\n" {
		t.Fatalf("run with a good -now = %q, %v", out.String(), err)
	}
	if err := run([]string{"stats", "-wal", t.TempDir(), "-now", "yesterday"}, &out); err == nil || !strings.Contains(err.Error(), "-now") {
		t.Fatalf("run with a bad -now = %v, want an error naming -now", err)
	}
}
