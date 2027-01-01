package server

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"kvd.example/kvd/internal/config"
	"kvd.example/kvd/internal/store"
)

const hiddenRetention = 10 * time.Minute

type hiddenTime struct{ now time.Time }

func hiddenTombstoneServer(retention time.Duration) (*Server, *store.Store, *hiddenTime) {
	clock := &hiddenTime{now: time.Date(2026, 3, 1, 12, 0, 0, 0, time.UTC)}
	data := store.New(store.WithClock(func() time.Time { return clock.now }), store.WithTombstoneRetention(retention))
	return New(Deps{Config: config.Default(), Store: data}), data, clock
}

func hiddenBody(t *testing.T, code int, want int, body, wantBody string, what string) {
	t.Helper()
	if code != want || strings.TrimSpace(body) != wantBody {
		t.Fatalf("%s = %d %q, want %d %q", what, code, body, want, wantBody)
	}
}

func TestHiddenAReadSaysDeletedNotNoSuchKey(t *testing.T) {
	srv, _, clock := hiddenTombstoneServer(hiddenRetention)
	do(srv, "PUT", "/kv/a", "v")
	if w := do(srv, "DELETE", "/kv/a", ""); w.Code != http.StatusNoContent {
		t.Fatalf("DELETE = %d", w.Code)
	}
	w := do(srv, "GET", "/kv/a", "")
	hiddenBody(t, w.Code, http.StatusGone, w.Body.String(), `{"error":"deleted"}`, "GET of a deleted key")
	w = do(srv, "HEAD", "/kv/a", "")
	if w.Code != http.StatusGone || w.Body.Len() != 0 {
		t.Fatalf("HEAD of a deleted key = %d %q, want 410 and no body", w.Code, w.Body.String())
	}
	w = do(srv, "GET", "/kv/never", "")
	hiddenBody(t, w.Code, http.StatusNotFound, w.Body.String(), `{"error":"no such key"}`, "GET of a key that never existed")
	if w := do(srv, "HEAD", "/kv/never", ""); w.Code != http.StatusNotFound {
		t.Fatalf("HEAD of a key that never existed = %d", w.Code)
	}
	clock.now = clock.now.Add(hiddenRetention - time.Nanosecond)
	if w := do(srv, "GET", "/kv/a", ""); w.Code != http.StatusGone {
		t.Fatalf("GET one nanosecond before the tombstone is gone = %d, want 410", w.Code)
	}
	clock.now = clock.now.Add(time.Nanosecond)
	w = do(srv, "GET", "/kv/a", "")
	hiddenBody(t, w.Code, http.StatusNotFound, w.Body.String(), `{"error":"no such key"}`, "GET at the instant the tombstone is gone")
}

func TestHiddenAnExpiredKeyIsNotDeleted(t *testing.T) {
	srv, _, clock := hiddenTombstoneServer(hiddenRetention)
	do(srv, "PUT", "/kv/e?ttl=1m", "v")
	clock.now = clock.now.Add(time.Minute)
	w := do(srv, "GET", "/kv/e", "")
	hiddenBody(t, w.Code, http.StatusNotFound, w.Body.String(), `{"error":"no such key"}`, "GET of an expired key")
	if w := do(srv, "DELETE", "/kv/e", ""); w.Code != http.StatusNotFound {
		t.Fatalf("DELETE of an expired key = %d, want 404", w.Code)
	}
	if w := do(srv, "GET", "/kv/e", ""); w.Code != http.StatusNotFound {
		t.Fatalf("GET after the DELETE of an expired key = %d, want 404 (no tombstone)", w.Code)
	}
}

func TestHiddenTheBatchSaysDeletedToo(t *testing.T) {
	srv, _, _ := hiddenTombstoneServer(hiddenRetention)
	do(srv, "PUT", "/kv/a", "v")
	do(srv, "DELETE", "/kv/a", "")
	w := do(srv, "POST", "/batch", `[{"op":"get","key":"a"},{"op":"get","key":"never"},{"op":"delete","key":"a"},{"op":"set","key":"a","value":"again"},{"op":"get","key":"a"}]`)
	if w.Code != http.StatusOK {
		t.Fatalf("batch = %d", w.Code)
	}
	var got []Result
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || len(got) != 5 {
		t.Fatalf("batch body %q: %v", w.Body.String(), err)
	}
	want := []Result{
		{Status: 410, Error: "deleted"},
		{Status: 404, Error: "no such key"},
		{Status: 404, Error: "no such key"},
		{Status: 204},
		{Status: 200, Value: "again"},
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("result %d = %+v, want %+v", i, got[i], want[i])
		}
	}
}

func TestHiddenADeleteOfADeletedKeyIsNoSuchKey(t *testing.T) {
	srv, _, _ := hiddenTombstoneServer(hiddenRetention)
	do(srv, "PUT", "/kv/a", "v")
	do(srv, "DELETE", "/kv/a", "")
	w := do(srv, "DELETE", "/kv/a", "")
	hiddenBody(t, w.Code, http.StatusNotFound, w.Body.String(), `{"error":"no such key"}`, "second DELETE")
	if w := do(srv, "PUT", "/kv/a", "back"); w.Code != http.StatusNoContent {
		t.Fatalf("PUT over a tombstone = %d", w.Code)
	}
	if w := do(srv, "GET", "/kv/a", ""); w.Code != http.StatusOK || w.Body.String() != "back" {
		t.Fatalf("GET = %d %q", w.Code, w.Body.String())
	}
}

func TestHiddenAMissOfADeletedKeyIsCounted(t *testing.T) {
	srv, _, _ := hiddenTombstoneServer(hiddenRetention)
	do(srv, "PUT", "/kv/a", "v")
	do(srv, "DELETE", "/kv/a", "")
	do(srv, "GET", "/kv/a", "")
	do(srv, "GET", "/kv/never", "")
	if text := do(srv, "GET", "/metrics", "").Body.String(); !strings.Contains(text, "misses 2\n") {
		t.Fatalf("metrics = %q, want misses 2", text)
	}
}

func TestHiddenATombstoneIsNotListedOrCounted(t *testing.T) {
	srv, _, _ := hiddenTombstoneServer(hiddenRetention)
	for _, k := range []string{"a", "b", "c"} {
		do(srv, "PUT", "/kv/"+k, "v")
	}
	do(srv, "DELETE", "/kv/b", "")
	var scan struct {
		Keys      []string `json:"keys"`
		Truncated bool     `json:"truncated"`
	}
	if err := json.Unmarshal(do(srv, "GET", "/scan?limit=2", "").Body.Bytes(), &scan); err != nil {
		t.Fatal(err)
	}
	if len(scan.Keys) != 2 || scan.Keys[0] != "a" || scan.Keys[1] != "c" || scan.Truncated {
		t.Fatalf("scan = %+v, want [a c] and not truncated", scan)
	}
	var health struct {
		Keys int `json:"keys"`
	}
	if err := json.Unmarshal(do(srv, "GET", "/healthz", "").Body.Bytes(), &health); err != nil || health.Keys != 2 {
		t.Fatalf("healthz keys = %d, %v, want 2", health.Keys, err)
	}
}
