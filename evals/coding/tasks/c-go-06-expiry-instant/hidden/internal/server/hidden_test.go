package server

import (
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"kvd.example/kvd/internal/config"
	"kvd.example/kvd/internal/store"
)

func hiddenServer(t *testing.T) (*Server, *store.Store, *time.Time, *int) {
	t.Helper()
	now := time.Date(2027, 1, 2, 12, 0, 0, 0, time.UTC)
	s := store.New(store.WithClock(func() time.Time { return now }))
	logged := 0
	s.OnWrite(func(store.Entry, bool) { logged++ })
	return New(Deps{Config: config.Default(), Store: s}), s, &now, &logged
}

func TestHiddenExpiredKeyIsNotFoundOnEveryRoute(t *testing.T) {
	srv, _, now, _ := hiddenServer(t)
	for _, key := range []string{"gone", "a/gone-too"} {
		if w := do(srv, "PUT", "/kv/"+key+"?ttl=10s", "x"); w.Code != http.StatusNoContent {
			t.Fatalf("PUT %s = %d", key, w.Code)
		}
	}
	do(srv, "PUT", "/kv/stays", "x")
	do(srv, "PUT", "/kv/later?ttl=11s", "x")

	check := func(label string, gone bool, left ...string) {
		t.Helper()
		var scan struct{ Keys []string }
		if err := json.Unmarshal(do(srv, "GET", "/scan", "").Body.Bytes(), &scan); err != nil {
			t.Fatal(err)
		}
		var health struct{ Keys int }
		if err := json.Unmarshal(do(srv, "GET", "/healthz", "").Body.Bytes(), &health); err != nil {
			t.Fatal(err)
		}
		wantKeys, wantCount := []string{"a/gone-too", "gone", "later", "stays"}, 4
		if gone {
			wantKeys, wantCount = left, len(left)
		}
		if len(scan.Keys) != len(wantKeys) || health.Keys != wantCount {
			t.Errorf("%s: /scan lists %v and /healthz counts %d, want %v and %d", label, scan.Keys, health.Keys, wantKeys, wantCount)
		}
		for i := range wantKeys {
			if i < len(scan.Keys) && scan.Keys[i] != wantKeys[i] {
				t.Errorf("%s: /scan lists %v, want %v", label, scan.Keys, wantKeys)
				break
			}
		}
		var results []Result
		if err := json.Unmarshal(do(srv, "POST", "/batch", `[{"op":"get","key":"gone"},{"op":"get","key":"stays"}]`).Body.Bytes(), &results); err != nil || len(results) != 2 {
			t.Fatalf("batch: %v", err)
		}
		wantStatus := http.StatusOK
		if gone {
			wantStatus = http.StatusNotFound
		}
		if results[0].Status != wantStatus || results[1].Status != http.StatusOK {
			t.Errorf("%s: batch get statuses %d and %d, want %d and 200", label, results[0].Status, results[1].Status, wantStatus)
		}
	}

	*now = now.Add(10*time.Second - time.Nanosecond)
	check("a nanosecond before", false)
	*now = now.Add(time.Nanosecond)
	check("at the instant", true, "later", "stays")
	*now = now.Add(time.Hour)
	check("long after", true, "stays")
}

func TestHiddenDeleteOfExpiredKeyIsNotFoundAndLogsNothing(t *testing.T) {
	srv, _, now, logged := hiddenServer(t)
	do(srv, "PUT", "/kv/session?ttl=5s", "x")
	before := *logged
	*now = now.Add(5 * time.Second)
	if w := do(srv, "DELETE", "/kv/session", ""); w.Code != http.StatusNotFound {
		t.Fatalf("DELETE at the instant = %d, want 404", w.Code)
	}
	if *logged != before {
		t.Fatalf("the DELETE of an expired key wrote %d log records", *logged-before)
	}
}

func TestHiddenIfMatchSeesAnExpiredKeyAsAbsent(t *testing.T) {
	srv, s, now, _ := hiddenServer(t)
	do(srv, "PUT", "/kv/lease?ttl=5s", "old")
	e, _ := s.Get("lease")
	*now = now.Add(5 * time.Second)
	if w := do(srv, "PUT", "/kv/lease", "new", "If-Match", `"`+"1"+`"`); w.Code != http.StatusPreconditionFailed || e.Version != 1 {
		t.Fatalf("If-Match of the expired version = %d, want 412", w.Code)
	}
	if w := do(srv, "PUT", "/kv/lease", "new", "If-Match", `"0"`); w.Code != http.StatusNoContent {
		t.Fatalf("If-Match 0 (the key must be absent) = %d, want 204", w.Code)
	}
}
