package replica

import (
	"errors"
	"strings"
	"testing"
	"time"

	"kvd.example/kvd/internal/store"
	"kvd.example/kvd/internal/wal"
)

// hiddenLogSource serves a follower from a log the way a primary would: the records above the version asked for, in the order the log holds them.
type hiddenLogSource struct{ log *wal.Log }

var errHiddenEnough = errors.New("enough")

func (s *hiddenLogSource) Fetch(after uint64, maxBytes int64) ([]wal.Record, error) {
	var out []wal.Record
	var used int64
	err := s.log.Replay(func(r wal.Record) error {
		if r.Version <= after {
			return nil
		}
		size := int64(len(r.Key) + len(r.Value))
		if len(out) > 0 && used+size > maxBytes {
			return errHiddenEnough
		}
		out = append(out, r)
		used += size
		return nil
	})
	if err != nil && !errors.Is(err, errHiddenEnough) {
		return nil, err
	}
	return out, nil
}

func hiddenOpenLog(t *testing.T, dir string) *wal.Log {
	t.Helper()
	l, err := wal.Open(dir, wal.Options{SegmentBytes: 64, Sync: false})
	if err != nil {
		t.Fatal(err)
	}
	return l
}

// hiddenPrimary replays the log into a store as kvd does at startup and then logs every change.
func hiddenPrimary(t *testing.T, l *wal.Log, clock *time.Time) *store.Store {
	t.Helper()
	s := store.New(store.WithClock(func() time.Time { return *clock }))
	if err := l.Replay(func(r wal.Record) error {
		if r.Op == wal.OpSet {
			s.Restore(store.Entry{Key: r.Key, Value: r.Value, Version: r.Version, ExpiresAt: r.ExpiresAt})
		} else {
			s.Forget(r.Key, r.Version)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	s.OnWrite(func(e store.Entry, deleted bool) {
		op := wal.OpSet
		if deleted {
			op = wal.OpDelete
		}
		if err := l.Append(wal.Record{Op: op, Key: e.Key, Value: e.Value, Version: e.Version, ExpiresAt: e.ExpiresAt}); err != nil {
			t.Error(err)
		}
	})
	return s
}

func hiddenValue(text string) []byte { return []byte(text + strings.Repeat(".", 48)) }

func TestHiddenAFollowerOfACompactedLogMissesNoKey(t *testing.T) {
	clock := time.Date(2026, 3, 1, 12, 0, 0, 0, time.UTC)
	dir := t.TempDir()
	l := hiddenOpenLog(t, dir)
	defer l.Close()
	p := hiddenPrimary(t, l, &clock)
	for _, key := range []string{"z", "a", "m"} {
		if _, err := p.Set(key, hiddenValue(key), 0); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := p.Set("x", hiddenValue("x"), time.Minute); err != nil {
		t.Fatal(err)
	}
	clock = clock.Add(time.Hour)
	if err := l.Compact(clock); err != nil {
		t.Fatal(err)
	}

	follower := store.New(store.WithClock(func() time.Time { return clock }))
	f := NewFollower(follower, &hiddenLogSource{log: l}, Options{BatchBytes: 1})
	if _, err := f.Sync(); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"z", "a", "m"} {
		if _, err := follower.Get(key); err != nil {
			t.Errorf("the follower of a compacted log has no %q: %v (keys %v)", key, err, follower.Keys(""))
		}
	}
}

func TestHiddenAFollowerThatWasAheadOfACompactionGetsTheNextWrite(t *testing.T) {
	clock := time.Date(2026, 3, 1, 12, 0, 0, 0, time.UTC)
	dir := t.TempDir()
	l := hiddenOpenLog(t, dir)
	src := &hiddenLogSource{log: l}
	p := hiddenPrimary(t, l, &clock)
	for _, key := range []string{"a", "c"} {
		if _, err := p.Set(key, hiddenValue(key), 0); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := p.Set("b", hiddenValue("b"), time.Minute); err != nil {
		t.Fatal(err)
	}
	follower := store.New(store.WithClock(func() time.Time { return clock }))
	f := NewFollower(follower, src, Options{BatchBytes: 1})
	if _, err := f.Sync(); err != nil {
		t.Fatal(err)
	}
	if f.Applied() != 3 {
		t.Fatalf("Applied = %d before the compaction; want 3", f.Applied())
	}

	clock = clock.Add(time.Hour) // b has expired
	if err := l.Compact(clock); err != nil {
		t.Fatal(err)
	}
	l.Close()

	l = hiddenOpenLog(t, dir)
	defer l.Close()
	src.log = l
	p = hiddenPrimary(t, l, &clock)
	e, err := p.Set("k", hiddenValue("new"), 0)
	if err != nil {
		t.Fatal(err)
	}
	if e.Version != 4 {
		t.Fatalf("the first write after the restart got version %d; want 4, above the 3 the follower has applied", e.Version)
	}
	if _, err := f.Sync(); err != nil {
		t.Fatal(err)
	}
	got, err := follower.Get("k")
	if err != nil || !strings.HasPrefix(string(got.Value), "new") {
		t.Fatalf("the follower has %+v, %v for the write made after the compaction", got, err)
	}
}
