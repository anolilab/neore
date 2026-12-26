package admin

import (
	"bytes"
	"strings"
	"testing"
	"time"

	"kvd.example/kvd/internal/store"
)

func TestHiddenDumpSkipsExpiredEntries(t *testing.T) {
	now := time.Date(2027, 1, 2, 12, 0, 0, 0, time.UTC)
	s := store.New(store.WithClock(func() time.Time { return now }))
	s.Set("short", []byte("1"), 5*time.Second)
	s.Set("long", []byte("2"), time.Hour)
	s.Set("forever", []byte("3"), 0)
	now = now.Add(5 * time.Second)

	var out bytes.Buffer
	n, err := Dump(&out, s, "")
	if err != nil || n != 2 || strings.Contains(out.String(), `"short"`) {
		t.Fatalf("Dump at the instant wrote %d entries (%v): %s", n, err, out.String())
	}
	stats := Collect(s)
	if stats.Keys != 2 || stats.WithExpiry != 1 || stats.Bytes != len("long")+1+len("forever")+1 {
		t.Fatalf("Collect at the instant = %+v", stats)
	}
}
