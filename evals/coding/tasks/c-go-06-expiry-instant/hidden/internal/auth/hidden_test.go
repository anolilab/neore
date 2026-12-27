package auth

import (
	"errors"
	"testing"
	"time"

	"kvd.example/kvd/internal/store"
)

func TestHiddenRevokedAndExpiredAreUnauthorized(t *testing.T) {
	now := time.Date(2027, 1, 2, 12, 0, 0, 0, time.UTC)
	a := New(store.New(store.WithClock(func() time.Time { return now })))
	if err := a.Issue("t", "alice", time.Minute); err != nil {
		t.Fatal(err)
	}
	now = now.Add(time.Minute - time.Nanosecond)
	if owner, err := a.Owner("t"); err != nil || owner != "alice" {
		t.Fatalf("a token a nanosecond before its expiry: %q, %v", owner, err)
	}
	now = now.Add(time.Nanosecond)
	if _, err := a.Owner("t"); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("a token at the instant of its expiry: %v, want unauthorized", err)
	}
}
