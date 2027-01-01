package wal

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"kvd.example/kvd/internal/store"
)

var hiddenNow = time.Date(2026, 3, 1, 12, 0, 0, 0, time.UTC)

func hiddenValue(text string) []byte { return []byte(text + strings.Repeat(".", 48)) }

func hiddenSet(key string, version uint64, expires time.Time) Record {
	return Record{Op: OpSet, Key: key, Value: hiddenValue(fmt.Sprintf("%s#%d", key, version)), Version: version, ExpiresAt: expires}
}

func hiddenOpen(t *testing.T, dir string, fault func(string) error) *Log {
	t.Helper()
	l, err := Open(dir, Options{SegmentBytes: 64, Sync: false, Fault: fault})
	if err != nil {
		t.Fatal(err)
	}
	return l
}

// hiddenFill appends the records, one to a segment, into a fresh log in dir and returns it still open.
func hiddenFill(t *testing.T, dir string, fault func(string) error, recs []Record) *Log {
	t.Helper()
	l := hiddenOpen(t, dir, fault)
	for _, r := range recs {
		if err := l.Append(r); err != nil {
			t.Fatal(err)
		}
	}
	if n, _ := l.Segments(); n != len(recs) {
		t.Fatalf("the test wants one record per segment: %d records, %d segments", len(recs), n)
	}
	return l
}

// hiddenState replays the log in dir into a store the way kvd does, at the given clock, and describes what it holds.
func hiddenState(t *testing.T, dir string, at time.Time) (string, uint64) {
	t.Helper()
	l := hiddenOpen(t, dir, nil)
	defer l.Close()
	s := store.New(store.WithClock(func() time.Time { return at }))
	if err := l.Replay(func(r Record) error {
		if r.Op == OpSet {
			s.Restore(store.Entry{Key: r.Key, Value: r.Value, Version: r.Version, ExpiresAt: r.ExpiresAt})
		} else {
			s.Forget(r.Key, r.Version)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	var parts []string
	for _, key := range s.Keys("") {
		e, err := s.Get(key)
		if err != nil {
			t.Fatal(err)
		}
		parts = append(parts, fmt.Sprintf("%s=v%d:%s", key, e.Version, strings.TrimRight(string(e.Value), ".")))
	}
	return strings.Join(parts, " "), s.Version()
}

var hiddenLater = time.Date(2099, 1, 1, 0, 0, 0, 0, time.UTC)

// hiddenScenario: eight records, one to a segment. At hiddenNow the live keys are a (version 4), b (2) and d (7); c was deleted, e and f have expired,
// and the highest version, 8, is an expired record.
func hiddenScenario() []Record {
	return []Record{
		hiddenSet("a", 1, time.Time{}),
		hiddenSet("b", 2, hiddenLater),
		hiddenSet("c", 3, time.Time{}),
		hiddenSet("a", 4, time.Time{}),
		hiddenSet("e", 5, hiddenNow.Add(-time.Hour)),
		{Op: OpDelete, Key: "c", Version: 6},
		hiddenSet("d", 7, time.Time{}),
		hiddenSet("f", 8, hiddenNow.Add(-2*time.Hour)),
	}
}

const hiddenScenarioState = "a=v4:a#4 b=v2:b#2 d=v7:d#7"

func TestHiddenTheLatestVersionWinsWhereverItIs(t *testing.T) {
	dir := t.TempDir()
	l := hiddenFill(t, dir, nil, []Record{
		hiddenSet("a", 1, time.Time{}),
		hiddenSet("b", 4, time.Time{}),
		hiddenSet("b", 2, time.Time{}), // older, later in the file
		hiddenSet("c", 3, time.Time{}),
		{Op: OpDelete, Key: "c", Version: 6},
		hiddenSet("c", 5, time.Time{}), // older than the delete, later in the file
	})
	if err := l.Compact(hiddenNow); err != nil {
		t.Fatal(err)
	}
	l.Close()
	state, version := hiddenState(t, dir, hiddenNow)
	if state != "a=v1:a#1 b=v4:b#4" || version != 6 {
		t.Fatalf("after the compaction the log gives %q at version %d; want \"a=v1:a#1 b=v4:b#4\" at version 6", state, version)
	}
}

func TestHiddenTheBoundaryOfExpiryIsExpired(t *testing.T) {
	at := hiddenNow
	for _, c := range []struct {
		now  time.Time
		want string
	}{
		{at, "j=v2:j#2"},
		{at.Add(-time.Nanosecond), "j=v2:j#2 k=v1:k#1"},
	} {
		dir := t.TempDir()
		l := hiddenFill(t, dir, nil, []Record{hiddenSet("k", 1, at), hiddenSet("j", 2, time.Time{})})
		if err := l.Compact(c.now); err != nil {
			t.Fatal(err)
		}
		l.Close()
		// a store whose clock is a nanosecond before the boundary shows whatever the compacted log still holds
		state, _ := hiddenState(t, dir, at.Add(-time.Nanosecond))
		if state != c.want {
			t.Errorf("Compact(%s) of a key that expires at %s leaves %q; want %q", c.now.Format(time.RFC3339Nano), at.Format(time.RFC3339Nano), state, c.want)
		}
	}
}

func TestHiddenTheCompactedSegmentIsInVersionOrder(t *testing.T) {
	dir := t.TempDir()
	l := hiddenFill(t, dir, nil, []Record{
		hiddenSet("z", 1, time.Time{}),
		hiddenSet("a", 2, time.Time{}),
		hiddenSet("m", 3, time.Time{}),
		hiddenSet("x", 4, hiddenNow.Add(-time.Hour)),
	})
	if err := l.Compact(hiddenNow); err != nil {
		t.Fatal(err)
	}
	var versions []uint64
	if err := l.Replay(func(r Record) error { versions = append(versions, r.Version); return nil }); err != nil {
		t.Fatal(err)
	}
	l.Close()
	if !sort.SliceIsSorted(versions, func(i, j int) bool { return versions[i] < versions[j] }) || len(versions) < 3 {
		t.Fatalf("the compacted log replays versions %v; they must ascend", versions)
	}
}

func TestHiddenTheVersionSurvivesAnExpiredRecordAtTheTop(t *testing.T) {
	dir := t.TempDir()
	l := hiddenFill(t, dir, nil, []Record{hiddenSet("a", 1, time.Time{}), hiddenSet("b", 7, hiddenNow.Add(-time.Minute))})
	if err := l.Compact(hiddenNow); err != nil {
		t.Fatal(err)
	}
	l.Close()
	state, version := hiddenState(t, dir, hiddenNow)
	if state != "a=v1:a#1" || version != 7 {
		t.Fatalf("after the compaction the log gives %q at version %d; want \"a=v1:a#1\" at version 7", state, version)
	}
}

func TestHiddenTheVersionSurvivesADeleteAtTheTop(t *testing.T) {
	dir := t.TempDir()
	l := hiddenFill(t, dir, nil, []Record{hiddenSet("a", 1, time.Time{}), hiddenSet("b", 2, time.Time{}), {Op: OpDelete, Key: "b", Version: 9}})
	if err := l.Compact(hiddenNow); err != nil {
		t.Fatal(err)
	}
	l.Close()

	l = hiddenOpen(t, dir, nil)
	defer l.Close()
	s := store.New(store.WithClock(func() time.Time { return hiddenNow }))
	if err := l.Replay(func(r Record) error {
		if r.Op == OpSet {
			s.Restore(store.Entry{Key: r.Key, Value: r.Value, Version: r.Version, ExpiresAt: r.ExpiresAt})
		} else {
			s.Forget(r.Key, r.Version)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	e, err := s.Set("next", []byte("x"), 0)
	if err != nil || e.Version != 10 {
		t.Fatalf("the first write after the restart got version %d, %v; want 10, above every version the log held", e.Version, err)
	}
}

func TestHiddenTheCompactedSegmentTakesTheNameOfTheOldestItReplaces(t *testing.T) {
	dir := t.TempDir()
	l := hiddenFill(t, dir, nil, []Record{hiddenSet("a", 1, time.Time{}), hiddenSet("b", 2, time.Time{}), hiddenSet("a", 3, time.Time{}), hiddenSet("c", 4, time.Time{})})
	if err := l.Compact(hiddenNow); err != nil {
		t.Fatal(err)
	}
	if n, err := l.Segments(); err != nil || n != 2 {
		t.Fatalf("Segments = %d, %v; want 2", n, err)
	}
	l.Close()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, e := range entries {
		names = append(names, e.Name())
	}
	if fmt.Sprint(names) != "[seg-000000.log seg-000004.log]" {
		t.Fatalf("the directory holds %v; want the compacted seg-000000.log and the segment for new writes, seg-000004.log", names)
	}
}

func TestHiddenARestartAfterAFailureAtAnyPointSeesTheSameKeys(t *testing.T) {
	stops := []struct {
		step string
		n    int
	}{{"rolled", 1}, {"writing", 1}, {"writing", 3}, {"written", 1}, {"installed", 1}}
	for n := 1; n <= 7; n++ {
		stops = append(stops, struct {
			step string
			n    int
		}{"removed", n})
	}
	stop := errors.New("crash")
	for _, at := range stops {
		dir := t.TempDir()
		calls := map[string]int{}
		l := hiddenFill(t, dir, func(step string) error {
			calls[step]++
			if step == at.step && calls[step] == at.n {
				return stop
			}
			return nil
		}, hiddenScenario())
		err := l.Compact(hiddenNow)
		l.Close()
		if !errors.Is(err, stop) {
			t.Errorf("a fault at %s #%d: Compact = %v; want the error of the hook (the step was not reached?)", at.step, at.n, err)
			continue
		}
		state, version := hiddenState(t, dir, hiddenNow)
		if state != hiddenScenarioState || version != 8 {
			t.Errorf("a restart after a failure at %s #%d sees %q at version %d; want %q at version 8", at.step, at.n, state, version, hiddenScenarioState)
		}
	}
}

func TestHiddenAnInterruptedCompactionCanBeRunAgain(t *testing.T) {
	stop := errors.New("crash")
	for _, step := range []string{"rolled", "writing", "written", "installed", "removed"} {
		dir := t.TempDir()
		l := hiddenFill(t, dir, func(s string) error {
			if s == step {
				return stop
			}
			return nil
		}, hiddenScenario())
		if err := l.Compact(hiddenNow); !errors.Is(err, stop) {
			t.Fatalf("fault at %s: Compact = %v", step, err)
		}
		l.Close()

		l = hiddenOpen(t, dir, nil)
		if err := l.Compact(hiddenNow); err != nil {
			t.Errorf("after a failure at %s the next Compact = %v", step, err)
			l.Close()
			continue
		}
		if n, err := l.Segments(); err != nil || n != 2 {
			t.Errorf("after a failure at %s and a second compaction Segments = %d, %v; want 2", step, n, err)
		}
		l.Close()
		entries, _ := os.ReadDir(dir)
		for _, e := range entries {
			if matched, _ := filepath.Match("seg-??????.log", e.Name()); !matched {
				t.Errorf("after a failure at %s and a second compaction the directory holds %q, which is not a segment", step, e.Name())
			}
		}
		if state, version := hiddenState(t, dir, hiddenNow); state != hiddenScenarioState || version != 8 {
			t.Errorf("after a failure at %s and a second compaction the log gives %q at version %d", step, state, version)
		}
	}
}

func TestHiddenAWriteDuringTheCompactionIsKept(t *testing.T) {
	for _, at := range []string{"rolled", "writing", "written", "installed", "removed"} {
		dir := t.TempDir()
		var l *Log
		wrote := false
		fault := func(step string) error {
			if step != at || wrote {
				return nil
			}
			wrote = true
			done := make(chan error, 1)
			go func() {
				if err := l.Append(hiddenSet("w", 20, time.Time{})); err != nil {
					done <- err
					return
				}
				done <- l.Append(Record{Op: OpDelete, Key: "b", Version: 21})
			}()
			select {
			case err := <-done:
				return err
			case <-time.After(10 * time.Second):
				return errors.New("Append did not return while the compaction was running")
			}
		}
		hiddenFill(t, dir, nil, hiddenScenario()).Close()
		// reopened with a large segment size: a write that is not sent to a segment of its own lands in the last one
		var err error
		if l, err = Open(dir, Options{SegmentBytes: 1 << 20, Sync: false, Fault: fault}); err != nil {
			t.Fatal(err)
		}
		if err := l.Compact(hiddenNow); err != nil {
			t.Errorf("a write at %s: Compact = %v", at, err)
			l.Close()
			continue
		}
		if !wrote {
			t.Errorf("the hook never saw %s", at)
		}
		if err := l.Append(hiddenSet("x", 22, time.Time{})); err != nil {
			t.Fatal(err)
		}
		l.Close()
		want := "a=v4:a#4 d=v7:d#7 w=v20:w#20 x=v22:x#22"
		if state, version := hiddenState(t, dir, hiddenNow); state != want || version != 22 {
			t.Errorf("a write made at %s: the log gives %q at version %d; want %q at version 22", at, state, version, want)
		}
	}
}

func TestHiddenCompactingACompactedLogChangesNothing(t *testing.T) {
	dir := t.TempDir()
	l := hiddenFill(t, dir, nil, hiddenScenario())
	defer l.Close()
	for i := 0; i < 2; i++ {
		if err := l.Compact(hiddenNow); err != nil {
			t.Fatal(err)
		}
		if n, _ := l.Segments(); n != 2 {
			t.Fatalf("after compaction %d Segments = %d; want 2", i+1, n)
		}
		if state, version := hiddenState(t, dir, hiddenNow); state != hiddenScenarioState || version != 8 {
			t.Fatalf("after compaction %d the log gives %q at version %d", i+1, state, version)
		}
	}
}
