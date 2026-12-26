package server

import (
	"net/http"
	"testing"
	"time"

	"kvd.example/kvd/internal/config"
	"kvd.example/kvd/internal/store"
)

func TestExpiredAtItsInstantIsNotFound(t *testing.T) {
	now := time.Date(2027, 1, 2, 12, 0, 0, 0, time.UTC)
	s := store.New(store.WithClock(func() time.Time { return now }))
	srv := New(Deps{Config: config.Default(), Store: s})
	if w := do(srv, "PUT", "/kv/session?ttl=30s", "alive"); w.Code != http.StatusNoContent {
		t.Fatalf("PUT = %d", w.Code)
	}
	now = now.Add(30*time.Second - time.Millisecond)
	if w := do(srv, "GET", "/kv/session", ""); w.Code != http.StatusOK {
		t.Fatalf("GET a millisecond before the instant = %d, want 200", w.Code)
	}
	now = now.Add(time.Millisecond)
	for _, method := range []string{"GET", "HEAD"} {
		if w := do(srv, method, "/kv/session", ""); w.Code != http.StatusNotFound {
			t.Fatalf("%s at the instant of expiry = %d, want 404", method, w.Code)
		}
	}
}
