package store

import (
	"errors"
	"testing"
	"time"
)

func TestHiddenTouchOfExpiredKey(t *testing.T) {
	s, clock := newClocked()
	s.Set("k", []byte("v"), time.Minute)
	clock.Advance(2 * time.Minute)
	if err := s.Touch("k", time.Hour); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Touch of an expired key = %v, want ErrNotFound", err)
	}
	if _, ok := s.Get("k"); ok {
		t.Fatal("Touch brought an expired key back")
	}
}

func TestHiddenRemainingReportsMissingAndPermanent(t *testing.T) {
	s, _ := newClocked()
	if _, _, err := s.Remaining("nope"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Remaining of a missing key = %v", err)
	}
	s.Set("forever", []byte("v"), 0)
	if _, finite, err := s.Remaining("forever"); err != nil || finite {
		t.Fatalf("Remaining of a permanent key = finite %v, err %v", finite, err)
	}
}

func TestHiddenCompareAndSetOnExpiredKeyActsAsCreate(t *testing.T) {
	s, clock := newClocked()
	s.Set("k", []byte("old"), time.Minute)
	clock.Advance(time.Hour)
	if _, err := s.CompareAndSet("k", []byte("new"), 0, 3); !errors.Is(err, ErrConflict) {
		t.Fatalf("expecting a version of an expired key = %v, want ErrConflict", err)
	}
	e, err := s.CompareAndSet("k", []byte("new"), 0, 0)
	if err != nil || string(e.Value) != "new" {
		t.Fatalf("create over an expired key = %+v, %v", e, err)
	}
}

func TestHiddenIncrementRestartsExpiredCounter(t *testing.T) {
	s, clock := newClocked()
	s.Set("n", []byte("41"), time.Minute)
	clock.Advance(time.Hour)
	got, err := s.Increment("n", 1)
	if err != nil || got != 1 {
		t.Fatalf("Increment of an expired counter = %d, %v; want 1", got, err)
	}
	s.Set("n", []byte("x1"), 0)
	if _, err := s.Increment("n", 1); err == nil {
		t.Fatal("a value that is not a counter must still be refused")
	}
}
