package store

import "testing"

func TestHiddenForgetRaisesTheVersionEvenForAnAbsentKey(t *testing.T) {
	s := New()
	if s.Forget("nope", 9) {
		t.Fatal("Forget reported that it removed a key the store did not hold")
	}
	if s.Version() != 9 {
		t.Fatalf("Version = %d after Forget(\"nope\", 9); want 9", s.Version())
	}
	if s.Forget("nope", 4) || s.Version() != 9 {
		t.Fatalf("a lower version must not lower the store's version: %d", s.Version())
	}
	e, err := s.Set("next", []byte("x"), 0)
	if err != nil || e.Version != 10 {
		t.Fatalf("the next write got version %d, %v; want 10", e.Version, err)
	}
}

func TestHiddenForgetStillKeepsANewerEntry(t *testing.T) {
	s := New()
	s.Restore(Entry{Key: "k", Value: []byte("v"), Version: 5})
	if s.Forget("k", 3) {
		t.Fatal("Forget removed an entry newer than the version it was given")
	}
	if _, err := s.Get("k"); err != nil || s.Version() != 5 {
		t.Fatalf("Get = %v, Version = %d; want the entry kept at version 5", err, s.Version())
	}
	if !s.Forget("k", 7) || s.Version() != 7 {
		t.Fatalf("Forget(\"k\", 7) must remove the key and raise the version to 7, got version %d", s.Version())
	}
}
