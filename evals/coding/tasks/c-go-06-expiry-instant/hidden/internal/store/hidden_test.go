package store

import (
	"errors"
	"testing"
	"time"
)

func hiddenStore() (*Store, *time.Time) {
	now := time.Date(2027, 1, 2, 12, 0, 0, 0, time.UTC)
	return New(WithClock(func() time.Time { return now })), &now
}

func TestHiddenCollectCountsOnlyLiveEntries(t *testing.T) {
	s, now := hiddenStore()
	s.Set("a", []byte("1"), 10*time.Second)
	s.Set("b", []byte("2"), 20*time.Second)
	s.Set("c", []byte("3"), 0)
	*now = now.Add(10 * time.Second)
	if s.Len() != 2 {
		t.Errorf("Len at the instant = %d, want 2", s.Len())
	}
	if keys := s.Keys(""); len(keys) != 2 || keys[0] != "b" || keys[1] != "c" {
		t.Errorf("Keys at the instant = %v, want [b c]", keys)
	}
	if _, err := s.Get("a"); !errors.Is(err, ErrNotFound) {
		t.Errorf("Get at the instant: %v", err)
	}
	if _, _, err := s.Remaining("a"); !errors.Is(err, ErrNotFound) {
		t.Errorf("Remaining at the instant: %v", err)
	}
	if err := s.Touch("a", time.Minute); !errors.Is(err, ErrNotFound) {
		t.Errorf("Touch of a key at its instant: %v", err)
	}
}

func TestHiddenSweepRemovesAtTheInstant(t *testing.T) {
	s, now := hiddenStore()
	s.Set("a", []byte("1"), 10*time.Second)
	s.Set("b", []byte("2"), 10*time.Second)
	s.Set("c", []byte("3"), 11*time.Second)
	*now = now.Add(10*time.Second - time.Nanosecond)
	if n := s.Sweep(); n != 0 {
		t.Errorf("Sweep a nanosecond early removed %d", n)
	}
	*now = now.Add(time.Nanosecond)
	if n := s.Sweep(); n != 2 {
		t.Errorf("Sweep at the instant removed %d, want 2", n)
	}
	if s.Len() != 1 {
		t.Errorf("Len after the sweep = %d", s.Len())
	}
}

func TestHiddenDeleteOfExpiredKey(t *testing.T) {
	s, now := hiddenStore()
	s.Set("a", []byte("1"), 10*time.Second)
	logged := 0
	s.OnWrite(func(Entry, bool) { logged++ })
	*now = now.Add(10 * time.Second)
	if err := s.Delete("a"); !errors.Is(err, ErrNotFound) || logged != 0 {
		t.Errorf("Delete at the instant: %v, %d log records", err, logged)
	}
}

func TestHiddenIncrementRestartsExpiredCounter(t *testing.T) {
	s, now := hiddenStore()
	s.Set("n", []byte("41"), 10*time.Second)
	*now = now.Add(10 * time.Second)
	if n, err := s.Increment("n", 1); err != nil || n != 1 {
		t.Errorf("Increment of a counter at its instant = %d, %v; want 1 (it starts again)", n, err)
	}
}

func TestHiddenCompareAndSetOnExpiredKeyActsAsCreate(t *testing.T) {
	s, now := hiddenStore()
	s.Set("k", []byte("old"), 10*time.Second)
	*now = now.Add(10 * time.Second)
	if _, err := s.CompareAndSet("k", []byte("new"), 0, 1); !errors.Is(err, ErrConflict) {
		t.Errorf("CompareAndSet with the old version = %v, want a conflict", err)
	}
	if _, err := s.CompareAndSet("k", []byte("new"), 0, 0); err != nil {
		t.Errorf("CompareAndSet with 0 (absent) = %v", err)
	}
}
