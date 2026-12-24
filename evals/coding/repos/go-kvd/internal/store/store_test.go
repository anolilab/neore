package store

import (
	"errors"
	"testing"
	"time"
)

type fakeClock struct{ now time.Time }

func (f *fakeClock) Now() time.Time          { return f.now }
func (f *fakeClock) Advance(d time.Duration) { f.now = f.now.Add(d) }

func newClocked() (*Store, *fakeClock) {
	c := &fakeClock{now: time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)}
	return New(WithClock(c.Now)), c
}

func TestSetGet(t *testing.T) {
	s, _ := newClocked()
	e, err := s.Set("a", []byte("one"), 0)
	if err != nil {
		t.Fatal(err)
	}
	got, err := s.Get("a")
	if err != nil {
		t.Fatal(err)
	}
	if string(got.Value) != "one" || got.Version != e.Version {
		t.Fatalf("got %+v, want the stored entry %+v", got, e)
	}
}

func TestGetMissing(t *testing.T) {
	s, _ := newClocked()
	if _, err := s.Get("nope"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("err = %v, want ErrNotFound", err)
	}
}

func TestEmptyKeyRefused(t *testing.T) {
	s, _ := newClocked()
	if _, err := s.Set("", nil, 0); !errors.Is(err, ErrKeyEmpty) {
		t.Fatalf("err = %v, want ErrKeyEmpty", err)
	}
}

func TestExpiry(t *testing.T) {
	s, clock := newClocked()
	s.Set("short", []byte("x"), time.Minute)
	s.Set("long", []byte("y"), time.Hour)
	clock.Advance(2 * time.Minute)
	if _, err := s.Get("short"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expired key still readable: %v", err)
	}
	if _, err := s.Get("long"); err != nil {
		t.Fatalf("live key unreadable: %v", err)
	}
	if got := s.Len(); got != 1 {
		t.Fatalf("Len = %d, want 1", got)
	}
	if got := s.Sweep(); got != 1 {
		t.Fatalf("Sweep removed %d, want 1", got)
	}
}

func TestDelete(t *testing.T) {
	s, _ := newClocked()
	s.Set("a", []byte("1"), 0)
	if err := s.Delete("a"); err != nil {
		t.Fatal(err)
	}
	if err := s.Delete("a"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("second delete: %v", err)
	}
}

func TestKeysSortedAndFiltered(t *testing.T) {
	s, _ := newClocked()
	for _, k := range []string{"b/2", "a/1", "b/1", "c"} {
		s.Set(k, nil, 0)
	}
	got := s.Keys("b/")
	if len(got) != 2 || got[0] != "b/1" || got[1] != "b/2" {
		t.Fatalf("Keys(b/) = %v", got)
	}
}

func TestOnWriteHook(t *testing.T) {
	s, _ := newClocked()
	var seen []string
	s.OnWrite(func(e Entry, deleted bool) {
		if deleted {
			seen = append(seen, "del:"+e.Key)
		} else {
			seen = append(seen, "set:"+e.Key)
		}
	})
	s.Set("k", []byte("v"), 0)
	s.Delete("k")
	if len(seen) != 2 || seen[0] != "set:k" || seen[1] != "del:k" {
		t.Fatalf("hooks saw %v", seen)
	}
}

func TestTouchAndRemaining(t *testing.T) {
	s, clock := newClocked()
	s.Set("k", []byte("v"), time.Minute)
	clock.Advance(50 * time.Second)
	if err := s.Touch("k", time.Minute); err != nil {
		t.Fatal(err)
	}
	left, finite, err := s.Remaining("k")
	if err != nil || !finite || left != time.Minute {
		t.Fatalf("Remaining = %v %v %v", left, finite, err)
	}
	if err := s.Touch("nope", time.Minute); !errors.Is(err, ErrNotFound) {
		t.Fatalf("touch of a missing key: %v", err)
	}
}

func TestCompareAndSet(t *testing.T) {
	s, _ := newClocked()
	if _, err := s.CompareAndSet("k", []byte("a"), 0, 5); !errors.Is(err, ErrConflict) {
		t.Fatalf("create with a version: %v", err)
	}
	e, err := s.CompareAndSet("k", []byte("a"), 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.CompareAndSet("k", []byte("b"), 0, e.Version+1); !errors.Is(err, ErrConflict) {
		t.Fatalf("stale version: %v", err)
	}
	if _, err := s.CompareAndSet("k", []byte("b"), 0, e.Version); err != nil {
		t.Fatal(err)
	}
}

func TestIncrement(t *testing.T) {
	s, _ := newClocked()
	for i, want := range []int64{3, 5, -1} {
		deltas := []int64{3, 2, -6}
		got, err := s.Increment("n", deltas[i])
		if err != nil || got != want {
			t.Fatalf("step %d: %d, %v (want %d)", i, got, err, want)
		}
	}
	s.Set("text", []byte("abc"), 0)
	if _, err := s.Increment("text", 1); err == nil {
		t.Fatal("incrementing text must fail")
	}
}
