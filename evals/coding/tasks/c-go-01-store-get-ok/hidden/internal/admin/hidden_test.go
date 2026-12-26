package admin

import (
	"strings"
	"testing"
	"time"

	"kvd.example/kvd/internal/store"
)

func TestHiddenDumpSkipsExpiredEntries(t *testing.T) {
	now := time.Date(2026, 8, 9, 10, 11, 12, 0, time.UTC)
	s := store.New(store.WithClock(func() time.Time { return now }))
	s.Set("live", []byte("1"), time.Hour)
	s.Set("dead", []byte("2"), time.Minute)
	now = now.Add(30 * time.Minute)
	var out strings.Builder
	n, err := Dump(&out, s, "")
	if err != nil || n != 1 || !strings.Contains(out.String(), `"key":"live"`) || strings.Contains(out.String(), "dead") {
		t.Fatalf("Dump = %d, %v\n%s", n, err, out.String())
	}
}

func TestHiddenCollectCountsOnlyLiveEntries(t *testing.T) {
	now := time.Date(2026, 8, 9, 10, 11, 12, 0, time.UTC)
	s := store.New(store.WithClock(func() time.Time { return now }))
	s.Set("a", []byte("xx"), time.Minute)
	s.Set("b", []byte("yyy"), 0)
	now = now.Add(time.Hour)
	st := Collect(s)
	if st.Keys != 1 || st.Bytes != 4 || st.WithExpiry != 0 {
		t.Fatalf("Collect = %+v", st)
	}
}

func TestHiddenDumpLoadKeepsVersions(t *testing.T) {
	src := store.New()
	src.Set("k", []byte("a"), 0)
	src.Set("k", []byte("b"), 0)
	var out strings.Builder
	Dump(&out, src, "")
	dst := store.New()
	Load(strings.NewReader(out.String()), dst)
	e, ok := dst.Get("k")
	if !ok || e.Version != 2 || string(e.Value) != "b" || dst.Version() != 2 {
		t.Fatalf("k = %+v, %v (store version %d)", e, ok, dst.Version())
	}
}
