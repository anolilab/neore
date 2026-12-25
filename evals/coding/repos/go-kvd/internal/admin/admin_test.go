package admin

import (
	"strings"
	"testing"
	"time"

	"kvd.example/kvd/internal/store"
)

func TestDumpAndLoad(t *testing.T) {
	src := store.New()
	src.Set("a/1", []byte("one"), 0)
	src.Set("a/2", []byte("two"), time.Hour)
	src.Set("b/1", []byte("three"), 0)
	var out strings.Builder
	n, err := Dump(&out, src, "a/")
	if err != nil || n != 2 {
		t.Fatalf("Dump = %d, %v", n, err)
	}
	dst := store.New()
	taken, err := Load(strings.NewReader(out.String()), dst)
	if err != nil || taken != 2 {
		t.Fatalf("Load = %d, %v", taken, err)
	}
	e, err := dst.Get("a/2")
	if err != nil || string(e.Value) != "two" || e.ExpiresAt.IsZero() {
		t.Fatalf("a/2 = %+v, %v", e, err)
	}
	if _, err := dst.Get("b/1"); err == nil {
		t.Fatal("b/1 was outside the prefix")
	}
}

func TestLoadRejectsBadLine(t *testing.T) {
	if _, err := Load(strings.NewReader("{not json}\n"), store.New()); err == nil || !strings.Contains(err.Error(), "line 1") {
		t.Fatalf("Load = %v", err)
	}
}

func TestCollect(t *testing.T) {
	s := store.New()
	s.Set("k1", []byte("vv"), 0)
	s.Set("k2", []byte("v"), time.Hour)
	st := Collect(s)
	if st.Keys != 2 || st.Bytes != 7 || st.WithExpiry != 1 || st.Version != 2 {
		t.Fatalf("Collect = %+v", st)
	}
}
