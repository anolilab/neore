package store

import (
	"errors"
	"testing"
	"time"
)

type hiddenClock struct{ now time.Time }

func (c *hiddenClock) Now() time.Time          { return c.now }
func (c *hiddenClock) Advance(d time.Duration) { c.now = c.now.Add(d) }

const hiddenRetention = 10 * time.Minute

func hiddenStore(retention time.Duration) (*Store, *hiddenClock) {
	c := &hiddenClock{now: time.Date(2026, 3, 1, 12, 0, 0, 0, time.UTC)}
	return New(WithClock(c.Now), WithTombstoneRetention(retention)), c
}

func TestHiddenATombstoneIsInForceUntilItsInstant(t *testing.T) {
	s, clock := hiddenStore(hiddenRetention)
	s.Set("a", []byte("x"), 0)
	if err := s.Delete("a"); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"never"} {
		if _, err := s.Get(key); !errors.Is(err, ErrNotFound) || errors.Is(err, ErrDeleted) {
			t.Fatalf("Get of a key that never existed = %v, want ErrNotFound only", err)
		}
	}
	if _, err := s.Get("a"); !errors.Is(err, ErrDeleted) || !errors.Is(err, ErrNotFound) {
		t.Fatalf("Get of a deleted key = %v, want ErrDeleted, which is also ErrNotFound", err)
	}
	clock.Advance(hiddenRetention - time.Nanosecond)
	if _, err := s.Get("a"); !errors.Is(err, ErrDeleted) {
		t.Fatalf("Get one nanosecond before the instant = %v, want ErrDeleted", err)
	}
	clock.Advance(time.Nanosecond)
	if _, err := s.Get("a"); !errors.Is(err, ErrNotFound) || errors.Is(err, ErrDeleted) {
		t.Fatalf("Get at the instant = %v, want ErrNotFound only", err)
	}
}

func TestHiddenNoRetentionKeepsNoTombstone(t *testing.T) {
	s, _ := hiddenStore(0)
	s.Set("a", []byte("x"), time.Hour)
	if err := s.Delete("a"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Get("a"); !errors.Is(err, ErrNotFound) || errors.Is(err, ErrDeleted) {
		t.Fatalf("Get = %v, want ErrNotFound only", err)
	}
	if !s.Restore(Entry{Key: "a", Value: []byte("old"), Version: 1}) {
		t.Fatal("with no tombstone an older entry is taken, as before")
	}
}

func TestHiddenATombstoneRefusesAnOlderWriteUntilItIsGone(t *testing.T) {
	s, clock := hiddenStore(hiddenRetention)
	first, _ := s.Set("a", []byte("x"), 0)
	s.Delete("a")
	if s.Restore(Entry{Key: "a", Value: []byte("old"), Version: first.Version}) {
		t.Fatal("an older write was taken over the tombstone")
	}
	if _, err := s.Get("a"); !errors.Is(err, ErrDeleted) {
		t.Fatalf("Get = %v, want ErrDeleted", err)
	}
	clock.Advance(hiddenRetention - time.Nanosecond)
	if s.Restore(Entry{Key: "a", Value: []byte("old"), Version: first.Version}) {
		t.Fatal("an older write was taken one nanosecond before the tombstone is gone")
	}
	clock.Advance(time.Nanosecond)
	if !s.Restore(Entry{Key: "a", Value: []byte("old"), Version: first.Version}) {
		t.Fatal("a tombstone that is gone still held an older write back")
	}
	if e, err := s.Get("a"); err != nil || string(e.Value) != "old" {
		t.Fatalf("Get = %+v, %v", e, err)
	}
}

func TestHiddenANewerWriteReplacesTheTombstone(t *testing.T) {
	s, _ := hiddenStore(hiddenRetention)
	s.Set("a", []byte("x"), 0)
	s.Delete("a")
	tomb := s.Version()
	if _, err := s.CompareAndSet("a", []byte("y"), 0, 5); !errors.Is(err, ErrConflict) {
		t.Fatalf("CompareAndSet of a deleted key with a version = %v, want ErrConflict", err)
	}
	e, err := s.CompareAndSet("a", []byte("y"), 0, 0)
	if err != nil || e.Version <= tomb {
		t.Fatalf("CompareAndSet of a deleted key that must be absent = %+v, %v", e, err)
	}
	if got, err := s.Get("a"); err != nil || string(got.Value) != "y" {
		t.Fatalf("Get = %+v, %v", got, err)
	}
	s.Delete("a")
	if _, err := s.Set("a", []byte("z"), 0); err != nil {
		t.Fatal(err)
	}
	if got, err := s.Get("a"); err != nil || string(got.Value) != "z" {
		t.Fatalf("Get after Set over a tombstone = %+v, %v", got, err)
	}
}

func TestHiddenASecondDeleteDoesNotRenewTheTombstone(t *testing.T) {
	s, clock := hiddenStore(hiddenRetention)
	s.Set("a", []byte("x"), 0)
	s.Delete("a")
	version := s.Version()
	clock.Advance(hiddenRetention / 2)
	if err := s.Delete("a"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Delete of a deleted key = %v, want ErrNotFound", err)
	}
	if s.Version() != version {
		t.Fatalf("Delete of a deleted key changed the version from %d to %d", version, s.Version())
	}
	clock.Advance(hiddenRetention / 2)
	if _, err := s.Get("a"); !errors.Is(err, ErrNotFound) || errors.Is(err, ErrDeleted) {
		t.Fatalf("Get at the first delete's instant = %v, want ErrNotFound only", err)
	}
	if err := s.Delete("a"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Delete after the tombstone is gone = %v, want ErrNotFound", err)
	}
	if _, err := s.Get("a"); errors.Is(err, ErrDeleted) {
		t.Fatal("Delete of an absent key made a tombstone")
	}
}

func TestHiddenTheDeleteOfAnExpiredKeyLeavesNoTombstone(t *testing.T) {
	s, clock := hiddenStore(hiddenRetention)
	s.Set("a", []byte("x"), time.Minute)
	clock.Advance(time.Minute)
	if err := s.Delete("a"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Delete of an expired key = %v, want ErrNotFound", err)
	}
	if _, err := s.Get("a"); errors.Is(err, ErrDeleted) {
		t.Fatal("the delete of an expired key made a tombstone")
	}
}

func TestHiddenATombstoneIsNotAKeyAndSweepRemovesIt(t *testing.T) {
	s, clock := hiddenStore(hiddenRetention)
	s.Set("a", []byte("x"), 0)
	s.Set("b", []byte("y"), 0)
	s.Set("c", []byte("z"), 0)
	s.Delete("b")
	if got := s.Keys(""); len(got) != 2 || got[0] != "a" || got[1] != "c" {
		t.Fatalf("Keys = %v, want [a c]", got)
	}
	if got := s.Keys("b"); len(got) != 0 {
		t.Fatalf("Keys(b) = %v", got)
	}
	if s.Len() != 2 {
		t.Fatalf("Len = %d, want 2", s.Len())
	}
	if n := s.Sweep(); n != 0 {
		t.Fatalf("Sweep while the tombstone is in force removed %d", n)
	}
	if _, err := s.Get("b"); !errors.Is(err, ErrDeleted) {
		t.Fatalf("Get after Sweep = %v, want ErrDeleted", err)
	}
	clock.Advance(hiddenRetention)
	if n := s.Sweep(); n != 1 {
		t.Fatalf("Sweep of a tombstone that is gone removed %d, want 1", n)
	}
	if s.Len() != 2 {
		t.Fatalf("Len = %d, want 2", s.Len())
	}
}

func TestHiddenTheDeleteHookCarriesTheInstantOfTheTombstone(t *testing.T) {
	s, clock := hiddenStore(hiddenRetention)
	var seen []Entry
	s.OnWrite(func(e Entry, deleted bool) {
		if deleted {
			seen = append(seen, e)
		}
	})
	s.Set("a", []byte("x"), time.Hour)
	at := clock.Now()
	s.Delete("a")
	if len(seen) != 1 || !seen[0].ExpiresAt.Equal(at.Add(hiddenRetention)) || seen[0].Version != 2 {
		t.Fatalf("the hook got %+v, want a delete at version 2 that expires at %v", seen, at.Add(hiddenRetention))
	}

	none, _ := hiddenStore(0)
	var got []Entry
	none.OnWrite(func(e Entry, deleted bool) {
		if deleted {
			got = append(got, e)
		}
	})
	none.Set("a", []byte("x"), time.Hour)
	none.Delete("a")
	if len(got) != 1 || !got[0].ExpiresAt.IsZero() {
		t.Fatalf("with no retention the hook got %+v, want a zero ExpiresAt", got)
	}
}
