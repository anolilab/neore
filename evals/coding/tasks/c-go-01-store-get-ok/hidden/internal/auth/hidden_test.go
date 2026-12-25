package auth

import (
	"testing"
	"time"

	"kvd.example/kvd/internal/store"
)

func TestHiddenReissuedTokenKeepsNewOwner(t *testing.T) {
	a := New(store.New())
	a.Issue("t", "first", 0)
	a.Issue("t", "second", 0)
	owner, err := a.Owner("t")
	if err != nil || owner != "second" {
		t.Fatalf("Owner = %q, %v", owner, err)
	}
}

func TestHiddenRevokedAndExpiredAreUnauthorized(t *testing.T) {
	now := time.Date(2026, 5, 6, 7, 8, 9, 0, time.UTC)
	a := New(store.New(store.WithClock(func() time.Time { return now })))
	a.Issue("short", "bo", time.Minute)
	a.Issue("kept", "cy", 0)
	a.Revoke("kept")
	now = now.Add(time.Hour)
	for _, token := range []string{"short", "kept", "never"} {
		if _, err := a.Owner(token); err != ErrUnauthorized {
			t.Errorf("Owner(%q) = %v, want ErrUnauthorized", token, err)
		}
	}
}
