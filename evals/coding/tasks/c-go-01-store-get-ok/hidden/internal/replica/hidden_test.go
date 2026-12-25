package replica

import (
	"testing"

	"kvd.example/kvd/internal/store"
	"kvd.example/kvd/internal/wal"
)

func TestHiddenNewerRecordReplacesOlder(t *testing.T) {
	s := store.New()
	f := NewFollower(s, &sliceSource{}, DefaultOptions())
	f.Apply(wal.Record{Op: wal.OpSet, Key: "k", Value: []byte("v1"), Version: 2})
	f.Apply(wal.Record{Op: wal.OpSet, Key: "k", Value: []byte("v2"), Version: 5})
	e, ok := s.Get("k")
	if !ok || string(e.Value) != "v2" || e.Version != 5 {
		t.Fatalf("k = %+v, %v", e, ok)
	}
}

func TestHiddenEqualVersionIsNotReapplied(t *testing.T) {
	s := store.New()
	f := NewFollower(s, &sliceSource{}, DefaultOptions())
	f.Apply(wal.Record{Op: wal.OpSet, Key: "k", Value: []byte("first"), Version: 3})
	f.Apply(wal.Record{Op: wal.OpSet, Key: "k", Value: []byte("again"), Version: 3})
	if e, _ := s.Get("k"); string(e.Value) != "first" {
		t.Fatalf("a record with the same version replaced the value: %q", e.Value)
	}
}

func TestHiddenDeleteThenSet(t *testing.T) {
	s := store.New()
	f := NewFollower(s, &sliceSource{records: []wal.Record{
		{Op: wal.OpSet, Key: "k", Value: []byte("a"), Version: 1},
		{Op: wal.OpDelete, Key: "k", Version: 2},
		{Op: wal.OpSet, Key: "k", Value: []byte("b"), Version: 3},
	}}, DefaultOptions())
	if n, err := f.Sync(); err != nil || n != 3 {
		t.Fatalf("Sync = %d, %v", n, err)
	}
	if e, ok := s.Get("k"); !ok || string(e.Value) != "b" {
		t.Fatalf("k = %+v, %v", e, ok)
	}
}
