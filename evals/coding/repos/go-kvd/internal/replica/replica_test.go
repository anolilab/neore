package replica

import (
	"testing"

	"kvd.example/kvd/internal/store"
	"kvd.example/kvd/internal/wal"
)

type sliceSource struct {
	records []wal.Record
	asked   []int64
}

func (s *sliceSource) Fetch(after uint64, maxBytes int64) ([]wal.Record, error) {
	s.asked = append(s.asked, maxBytes)
	var out []wal.Record
	var used int64
	for _, r := range s.records {
		if r.Version <= after {
			continue
		}
		size := int64(len(r.Key) + len(r.Value))
		if len(out) > 0 && used+size > maxBytes {
			break
		}
		out = append(out, r)
		used += size
	}
	return out, nil
}

func TestSyncAppliesInOrder(t *testing.T) {
	primary := []wal.Record{
		{Op: wal.OpSet, Key: "a", Value: []byte("1"), Version: 1},
		{Op: wal.OpSet, Key: "b", Value: []byte("2"), Version: 2},
		{Op: wal.OpDelete, Key: "a", Version: 3},
		{Op: wal.OpSet, Key: "c", Value: []byte("3"), Version: 4},
	}
	s := store.New()
	f := NewFollower(s, &sliceSource{records: primary}, Options{BatchBytes: 4})
	n, err := f.Sync()
	if err != nil || n != 4 {
		t.Fatalf("Sync = %d, %v", n, err)
	}
	if _, err := s.Get("a"); err == nil {
		t.Fatal("a was deleted on the primary")
	}
	if e, err := s.Get("c"); err != nil || e.Version != 4 {
		t.Fatalf("c = %+v, %v", e, err)
	}
	if f.Applied() != 4 {
		t.Fatalf("Applied = %d", f.Applied())
	}
}

func TestStaleRecordIsSkipped(t *testing.T) {
	s := store.New()
	f := NewFollower(s, &sliceSource{}, DefaultOptions())
	f.Apply(wal.Record{Op: wal.OpSet, Key: "k", Value: []byte("new"), Version: 9})
	f.Apply(wal.Record{Op: wal.OpSet, Key: "k", Value: []byte("old"), Version: 4})
	e, _ := s.Get("k")
	if string(e.Value) != "new" {
		t.Fatalf("value = %q", e.Value)
	}
}

func TestParseBatchSize(t *testing.T) {
	for text, want := range map[string]int64{"4096": 4096, "256kib": 256 << 10, "2mb": 2_000_000} {
		if got, err := ParseBatchSize(text); err != nil || got != want {
			t.Errorf("ParseBatchSize(%q) = %d, %v; want %d", text, got, err, want)
		}
	}
	for _, text := range []string{"", "0", "kib", "x"} {
		if _, err := ParseBatchSize(text); err == nil {
			t.Errorf("ParseBatchSize(%q) accepted a bad size", text)
		}
	}
}
