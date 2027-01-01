package server

import (
	"net/http"
	"strings"
	"testing"
	"time"

	"kvd.example/kvd/internal/config"
	"kvd.example/kvd/internal/store"
)

func TestTombstoneAnswersGone(t *testing.T) {
	now := time.Date(2026, 3, 1, 12, 0, 0, 0, time.UTC)
	data := store.New(store.WithClock(func() time.Time { return now }), store.WithTombstoneRetention(10*time.Minute))
	srv := New(Deps{Config: config.Default(), Store: data})

	if w := do(srv, "PUT", "/kv/k", "v"); w.Code != http.StatusNoContent {
		t.Fatalf("PUT = %d", w.Code)
	}
	if w := do(srv, "DELETE", "/kv/k", ""); w.Code != http.StatusNoContent {
		t.Fatalf("DELETE = %d", w.Code)
	}
	w := do(srv, "GET", "/kv/k", "")
	if w.Code != http.StatusGone || strings.TrimSpace(w.Body.String()) != `{"error":"deleted"}` {
		t.Fatalf("GET of a deleted key = %d %q, want 410 {\"error\":\"deleted\"}", w.Code, w.Body.String())
	}
	if w := do(srv, "GET", "/kv/never", ""); w.Code != http.StatusNotFound {
		t.Fatalf("GET of a key that never existed = %d, want 404", w.Code)
	}
	if data.Restore(store.Entry{Key: "k", Value: []byte("old"), Version: 1}) {
		t.Fatal("an older write was taken over the tombstone")
	}

	now = now.Add(10 * time.Minute)
	if w := do(srv, "GET", "/kv/k", ""); w.Code != http.StatusNotFound {
		t.Fatalf("GET once the tombstone is gone = %d, want 404", w.Code)
	}
}
