package wal

import (
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"
)

// padded makes a value long enough that, with SegmentBytes 64, every record is in a segment of its own.
func padded(text string) []byte { return []byte(text + strings.Repeat(".", 48)) }

func TestCompactKeepsTheLiveKeysOnce(t *testing.T) {
	now := time.Date(2026, 3, 1, 12, 0, 0, 0, time.UTC)
	dir := t.TempDir()
	l, err := Open(dir, Options{SegmentBytes: 64, Sync: false})
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range []Record{
		{Op: OpSet, Key: "a", Value: padded("one"), Version: 1},
		{Op: OpSet, Key: "b", Value: padded("two"), Version: 2},
		{Op: OpSet, Key: "a", Value: padded("three"), Version: 3},
		{Op: OpSet, Key: "c", Value: padded("gone soon"), Version: 4, ExpiresAt: now.Add(-time.Hour)},
		{Op: OpSet, Key: "d", Value: padded("later"), Version: 5, ExpiresAt: now.Add(time.Hour)},
		{Op: OpDelete, Key: "b", Version: 6},
	} {
		if err := l.Append(r); err != nil {
			t.Fatal(err)
		}
	}
	if n, _ := l.Segments(); n != 6 {
		t.Fatalf("the test wants one record per segment, got %d segments", n)
	}
	if err := l.Compact(now); err != nil {
		t.Fatal(err)
	}
	if n, err := l.Segments(); err != nil || n != 2 {
		t.Fatalf("Segments after a compaction = %d, %v; want 2", n, err)
	}
	if err := l.Close(); err != nil {
		t.Fatal(err)
	}

	l, err = Open(dir, Options{SegmentBytes: 64, Sync: false})
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	seen := map[string]string{}
	if err := l.Replay(func(r Record) error {
		if r.Op != OpSet {
			return nil
		}
		if _, twice := seen[r.Key]; twice {
			return fmt.Errorf("key %q is in the compacted log twice", r.Key)
		}
		seen[r.Key] = fmt.Sprintf("v%d:%s", r.Version, strings.TrimRight(string(r.Value), "."))
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if fmt.Sprint(seen) != "map[a:v3:three d:v5:later]" {
		t.Fatalf("the compacted log holds %v; want a at version 3 and d at version 5 only", seen)
	}
}

func TestCompactCallsTheFaultHookAndStopsOnItsError(t *testing.T) {
	now := time.Date(2026, 3, 1, 12, 0, 0, 0, time.UTC)
	stop := errors.New("stop here")
	for _, step := range []string{"rolled", "written", "installed"} {
		var steps []string
		dir := t.TempDir()
		l, err := Open(dir, Options{SegmentBytes: 64, Sync: false, Fault: func(s string) error {
			steps = append(steps, s)
			if s == step {
				return stop
			}
			return nil
		}})
		if err != nil {
			t.Fatal(err)
		}
		for i, key := range []string{"a", "b", "c"} {
			if err := l.Append(Record{Op: OpSet, Key: key, Value: padded(key), Version: uint64(i + 1)}); err != nil {
				t.Fatal(err)
			}
		}
		if err := l.Compact(now); !errors.Is(err, stop) {
			t.Fatalf("Compact with a fault at %q = %v; want the error of the hook", step, err)
		}
		if steps[len(steps)-1] != step {
			t.Fatalf("the hook saw %v; Compact must stop at %q", steps, step)
		}
		l.Close()
	}

	var steps []string
	l, err := Open(t.TempDir(), Options{SegmentBytes: 64, Sync: false, Fault: func(s string) error { steps = append(steps, s); return nil }})
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	for i, key := range []string{"a", "b", "c"} {
		if err := l.Append(Record{Op: OpSet, Key: key, Value: padded(key), Version: uint64(i + 1)}); err != nil {
			t.Fatal(err)
		}
	}
	if err := l.Compact(now); err != nil {
		t.Fatal(err)
	}
	joined := " " + strings.Join(steps, " ") + " "
	for _, want := range []string{"rolled", "written", "installed", "removed"} {
		if !strings.Contains(joined, " "+want+" ") {
			t.Fatalf("the hook saw %v; it must see %q", steps, want)
		}
	}
}
