package server

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"kvd.example/kvd/internal/config"
	"kvd.example/kvd/internal/limiter"
	"kvd.example/kvd/internal/store"
	"kvd.example/kvd/internal/wal"
)

// TestIntegrationLifecycle drives a whole process lifetime: a busy first phase on the default settings, a log replay into a second store,
// and a settings reload that tightens the limits. Every step is logged; the log is long on purpose.
func TestIntegrationLifecycle(t *testing.T) {
	dir := t.TempDir()
	log, err := wal.Open(dir, wal.Options{SegmentBytes: 4096, Sync: false})
	if err != nil {
		t.Fatal(err)
	}
	defer log.Close()

	primary := store.New()
	primary.OnWrite(func(e store.Entry, deleted bool) {
		op := wal.OpSet
		if deleted {
			op = wal.OpDelete
		}
		if err := log.Append(wal.Record{Op: op, Key: e.Key, Value: e.Value, Version: e.Version, ExpiresAt: e.ExpiresAt}); err != nil {
			t.Errorf("append: %v", err)
		}
	})
	cfg := config.Default()
	srv := New(Deps{Config: cfg, Store: primary, Limiter: limiter.New(0, 0, nil)})

	t.Logf("phase 1: %d writes through the HTTP API", 100)
	for i := 0; i < 100; i++ {
		key := fmt.Sprintf("user/%03d", i)
		w := do(srv, "PUT", "/kv/"+key, fmt.Sprintf("profile-%d", i))
		t.Logf("PUT %s -> %d (version %s)", key, w.Code, w.Header().Get("X-Version"))
		if w.Code != http.StatusNoContent {
			t.Fatalf("PUT %s = %d", key, w.Code)
		}
	}

	t.Logf("phase 2: %d reads, every third key deleted", 100)
	for i := 0; i < 100; i++ {
		key := fmt.Sprintf("user/%03d", i)
		if i%3 == 0 {
			w := do(srv, "DELETE", "/kv/"+key, "")
			t.Logf("DELETE %s -> %d", key, w.Code)
			continue
		}
		w := do(srv, "GET", "/kv/"+key, "")
		t.Logf("GET %s -> %d %q", key, w.Code, w.Body.String())
		if w.Code != http.StatusOK {
			t.Fatalf("GET %s = %d", key, w.Code)
		}
	}

	segments, _ := log.Segments()
	t.Logf("the log has %d segments of at most %d bytes", segments, 4096)
	replayed := store.New()
	count := 0
	if err := log.Replay(func(r wal.Record) error {
		count++
		switch r.Op {
		case wal.OpSet:
			replayed.Restore(store.Entry{Key: r.Key, Value: r.Value, Version: r.Version, ExpiresAt: r.ExpiresAt})
		case wal.OpDelete:
			replayed.Forget(r.Key, r.Version)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	t.Logf("replayed %d records into a second store: %d keys (the first holds %d)", count, replayed.Len(), primary.Len())
	if replayed.Len() != primary.Len() {
		t.Fatalf("replay holds %d keys, the primary %d", replayed.Len(), primary.Len())
	}

	t.Logf("phase 3: reload the settings with tighter limits")
	text := strings.Join([]string{
		"# tightened after the capacity review",
		"wal_segment_size = 4KiB",
		"max_value_bytes = 1KiB",
		"rate_limit = 0",
	}, "\n")
	reloaded, err := config.Parse(strings.NewReader(text))
	if err != nil {
		t.Fatalf("reload: %v", err)
	}
	t.Logf("reloaded: segments of %d bytes, values up to %d bytes", reloaded.WALSegmentBytes, reloaded.MaxValueBytes)
	tight := New(Deps{Config: reloaded, Store: primary})
	big := httptest.NewRequest("PUT", "/kv/blob", strings.NewReader(strings.Repeat("z", 2048)))
	rec := httptest.NewRecorder()
	tight.ServeHTTP(rec, big)
	if rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("a 2048-byte value with a limit of 1KiB = %d, want 413", rec.Code)
	}
}
