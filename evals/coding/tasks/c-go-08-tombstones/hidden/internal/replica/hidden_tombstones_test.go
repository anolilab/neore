package replica

import (
	"errors"
	"testing"
	"time"

	"kvd.example/kvd/internal/store"
	"kvd.example/kvd/internal/wal"
)

func hiddenFollower(now *time.Time) (*Follower, *store.Store) {
	s := store.New(store.WithClock(func() time.Time { return *now }))
	return NewFollower(s, &sliceSource{}, DefaultOptions()), s
}

func TestHiddenAFollowerKeepsThePrimarysTombstone(t *testing.T) {
	now := time.Date(2026, 3, 1, 12, 0, 0, 0, time.UTC)
	f, s := hiddenFollower(&now)
	until := now.Add(10 * time.Minute)
	for _, r := range []wal.Record{
		{Op: wal.OpSet, Key: "a", Value: []byte("one"), Version: 3},
		{Op: wal.OpDelete, Key: "a", Version: 5, ExpiresAt: until},
		{Op: wal.OpSet, Key: "a", Value: []byte("late"), Version: 4},
	} {
		if err := f.Apply(r); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := s.Get("a"); !errors.Is(err, store.ErrDeleted) {
		t.Fatalf("Get = %v, want store.ErrDeleted", err)
	}
	if f.Applied() != 5 {
		t.Fatalf("Applied = %d, want 5", f.Applied())
	}
	now = until.Add(-time.Nanosecond)
	if _, err := s.Get("a"); !errors.Is(err, store.ErrDeleted) {
		t.Fatalf("Get one nanosecond before the instant = %v, want store.ErrDeleted", err)
	}
	now = until
	if _, err := s.Get("a"); !errors.Is(err, store.ErrNotFound) || errors.Is(err, store.ErrDeleted) {
		t.Fatalf("Get at the instant = %v, want ErrNotFound only", err)
	}
}

func TestHiddenAFollowerKeepsATombstoneForAKeyItNeverHeld(t *testing.T) {
	now := time.Date(2026, 3, 1, 12, 0, 0, 0, time.UTC)
	f, s := hiddenFollower(&now)
	if err := f.Apply(wal.Record{Op: wal.OpDelete, Key: "a", Version: 9, ExpiresAt: now.Add(time.Minute)}); err != nil {
		t.Fatal(err)
	}
	if s.Version() != 9 {
		t.Fatalf("Version = %d, want 9", s.Version())
	}
	if err := f.Apply(wal.Record{Op: wal.OpSet, Key: "a", Value: []byte("old"), Version: 7}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Get("a"); !errors.Is(err, store.ErrDeleted) {
		t.Fatalf("Get = %v, want store.ErrDeleted", err)
	}
	if e, err := s.Set("a", []byte("new"), 0); err != nil || e.Version <= 9 {
		t.Fatalf("Set after the delete = %+v, %v, want a version above 9", e, err)
	}
}

func TestHiddenAFollowerAppliesTheInstantOfTheRecordAlone(t *testing.T) {
	now := time.Date(2026, 3, 1, 12, 0, 0, 0, time.UTC)
	f, s := hiddenFollower(&now)
	// a zero instant and an instant that is not after the clock keep no tombstone
	for i, until := range []time.Time{{}, now} {
		key := string(rune('a' + i))
		f.Apply(wal.Record{Op: wal.OpSet, Key: key, Value: []byte("x"), Version: uint64(10 * (i + 1))})
		f.Apply(wal.Record{Op: wal.OpDelete, Key: key, Version: uint64(10*(i+1) + 5), ExpiresAt: until})
		if _, err := s.Get(key); !errors.Is(err, store.ErrNotFound) || errors.Is(err, store.ErrDeleted) {
			t.Fatalf("Get(%s) = %v, want ErrNotFound only", key, err)
		}
		f.Apply(wal.Record{Op: wal.OpSet, Key: key, Value: []byte("old"), Version: uint64(10*(i+1) + 2)})
		if _, err := s.Get(key); err != nil {
			t.Fatalf("Get(%s) after an older write with no tombstone = %v, want the entry back, as before", key, err)
		}
	}
}

func TestHiddenAnOlderDeleteDoesNotKillANewerValue(t *testing.T) {
	now := time.Date(2026, 3, 1, 12, 0, 0, 0, time.UTC)
	f, s := hiddenFollower(&now)
	f.Apply(wal.Record{Op: wal.OpSet, Key: "a", Value: []byte("new"), Version: 7})
	f.Apply(wal.Record{Op: wal.OpDelete, Key: "a", Version: 5, ExpiresAt: now.Add(time.Hour)})
	if e, err := s.Get("a"); err != nil || string(e.Value) != "new" {
		t.Fatalf("Get = %+v, %v, want the newer value", e, err)
	}
}
