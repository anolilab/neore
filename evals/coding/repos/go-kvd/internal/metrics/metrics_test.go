package metrics

import (
	"strings"
	"testing"
)

func TestCountersAndText(t *testing.T) {
	r := NewRegistry()
	r.Counter("reads").Inc()
	r.Counter("reads").Add(2)
	r.Counter("writes").Inc()
	if got := r.Counter("reads").Value(); got != 3 {
		t.Fatalf("reads = %d", got)
	}
	var out strings.Builder
	if err := r.WriteText(&out); err != nil {
		t.Fatal(err)
	}
	if out.String() != "reads 3\nwrites 1\n" {
		t.Fatalf("text = %q", out.String())
	}
}

func TestSnapshotIsACopy(t *testing.T) {
	r := NewRegistry()
	r.Counter("a").Inc()
	snap := r.Snapshot()
	snap["a"] = 99
	if r.Counter("a").Value() != 1 {
		t.Fatal("changing the snapshot changed the counter")
	}
}
