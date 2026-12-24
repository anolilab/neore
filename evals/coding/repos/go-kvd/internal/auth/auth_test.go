package auth

import (
	"net/http/httptest"
	"testing"
	"time"

	"kvd.example/kvd/internal/store"
)

func TestIssueOwnerRevoke(t *testing.T) {
	a := New(store.New())
	if err := a.Issue("t-1", "ada", 0); err != nil {
		t.Fatal(err)
	}
	owner, err := a.Owner("t-1")
	if err != nil || owner != "ada" {
		t.Fatalf("Owner = %q, %v", owner, err)
	}
	if err := a.Revoke("t-1"); err != nil {
		t.Fatal(err)
	}
	if _, err := a.Owner("t-1"); err != ErrUnauthorized {
		t.Fatalf("revoked token: %v", err)
	}
	if err := a.Revoke("never-issued"); err != nil {
		t.Fatalf("revoking an unknown token: %v", err)
	}
}

func TestExpiredTokenIsUnauthorized(t *testing.T) {
	now := time.Date(2026, 5, 6, 7, 8, 9, 0, time.UTC)
	s := store.New(store.WithClock(func() time.Time { return now }))
	a := New(s)
	a.Issue("short", "bo", time.Minute)
	now = now.Add(time.Hour)
	if _, err := a.Owner("short"); err != ErrUnauthorized {
		t.Fatalf("expired token: %v", err)
	}
}

func TestTokenOf(t *testing.T) {
	cases := map[string]string{"Bearer abc": "abc", "bearer  xyz ": "xyz", "Basic abc": "", "": "", "Bearer": ""}
	for header, want := range cases {
		r := httptest.NewRequest("GET", "/", nil)
		if header != "" {
			r.Header.Set("Authorization", header)
		}
		if got := TokenOf(r); got != want {
			t.Errorf("TokenOf(%q) = %q, want %q", header, got, want)
		}
	}
}
