package server

import (
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"kvd.example/kvd/internal/config"
	"kvd.example/kvd/internal/store"
)

func clocked(t *testing.T) (*Server, *store.Store, *time.Time) {
	t.Helper()
	now := time.Date(2026, 3, 4, 5, 6, 7, 0, time.UTC)
	s := store.New(store.WithClock(func() time.Time { return now }))
	return New(Deps{Config: config.Default(), Store: s}), s, &now
}

func TestHiddenExpiredKeyIsNotFoundOnEveryRoute(t *testing.T) {
	srv, s, now := clocked(t)
	s.Set("gone", []byte("v"), time.Minute)
	*now = now.Add(time.Hour)
	if w := do(srv, "GET", "/kv/gone", ""); w.Code != http.StatusNotFound {
		t.Fatalf("GET of an expired key = %d", w.Code)
	}
	if w := do(srv, "HEAD", "/kv/gone", ""); w.Code != http.StatusNotFound {
		t.Fatalf("HEAD of an expired key = %d", w.Code)
	}
	w := do(srv, "POST", "/batch", `[{"op":"get","key":"gone"}]`)
	var results []Result
	if err := json.Unmarshal(w.Body.Bytes(), &results); err != nil || len(results) != 1 || results[0].Status != http.StatusNotFound {
		t.Fatalf("batch get of an expired key = %v, %v", results, err)
	}
}

func TestHiddenLiveKeyKeepsItsHeaders(t *testing.T) {
	srv, s, _ := clocked(t)
	s.Set("k", []byte("hello"), time.Hour)
	w := do(srv, "GET", "/kv/k", "")
	if w.Code != http.StatusOK || w.Body.String() != "hello" || w.Header().Get("X-Version") != "1" || w.Header().Get("ETag") != `"1"` {
		t.Fatalf("GET = %d %q %v", w.Code, w.Body.String(), w.Header())
	}
	if w.Header().Get("X-Expires-At") != "2026-03-04T06:06:07Z" {
		t.Fatalf("X-Expires-At = %q", w.Header().Get("X-Expires-At"))
	}
	h := do(srv, "HEAD", "/kv/k", "")
	if h.Code != http.StatusOK || h.Header().Get("Content-Length") != "5" {
		t.Fatalf("HEAD = %d %v", h.Code, h.Header())
	}
}

func TestHiddenBatchGetReturnsValue(t *testing.T) {
	srv, s, _ := clocked(t)
	s.Set("a", []byte("one"), 0)
	w := do(srv, "POST", "/batch", `[{"op":"get","key":"a"},{"op":"get","key":"b"}]`)
	var results []Result
	if err := json.Unmarshal(w.Body.Bytes(), &results); err != nil {
		t.Fatal(err)
	}
	if results[0].Status != 200 || results[0].Value != "one" || results[1].Status != 404 {
		t.Fatalf("results = %+v", results)
	}
}
