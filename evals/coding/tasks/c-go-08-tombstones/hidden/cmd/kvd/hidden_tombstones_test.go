package main

import (
	"errors"
	"testing"
	"time"

	"kvd.example/kvd/internal/config"
	"kvd.example/kvd/internal/store"
	"kvd.example/kvd/internal/wal"
)

var hiddenStart = time.Date(2026, 3, 1, 12, 0, 0, 0, time.UTC)

func hiddenLog(t *testing.T, dir string) *wal.Log {
	t.Helper()
	log, err := wal.Open(dir, wal.Options{SegmentBytes: 4096})
	if err != nil {
		t.Fatal(err)
	}
	return log
}

func hiddenConfig(retention time.Duration) config.Config {
	cfg := config.Default()
	cfg.TombstoneRetention = retention
	return cfg
}

// a first run deletes "a" at hiddenStart with a retention of 10 minutes, the process stops, and a second run opens the same log at `restartAt`
func hiddenRestart(t *testing.T, restartAt time.Time, retention time.Duration) *store.Store {
	t.Helper()
	dir := t.TempDir()
	first := hiddenLog(t, dir)
	primary, err := openStore(hiddenConfig(10*time.Minute), first, func() time.Time { return hiddenStart }, nil)
	if err != nil {
		t.Fatal(err)
	}
	primary.Set("a", []byte("one"), 0)
	primary.Set("kept", []byte("two"), 0)
	if err := primary.Delete("a"); err != nil {
		t.Fatal(err)
	}
	first.Close()

	second := hiddenLog(t, dir)
	t.Cleanup(func() { second.Close() })
	data, err := openStore(hiddenConfig(retention), second, func() time.Time { return restartAt }, nil)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func TestHiddenARestartKeepsATombstoneInForce(t *testing.T) {
	data := hiddenRestart(t, hiddenStart.Add(9*time.Minute), 10*time.Minute)
	if _, err := data.Get("a"); !errors.Is(err, store.ErrDeleted) {
		t.Fatalf("Get after the restart = %v, want store.ErrDeleted", err)
	}
	if data.Restore(store.Entry{Key: "a", Value: []byte("late"), Version: 1}) {
		t.Fatal("an older write was taken over the tombstone after the restart")
	}
	if e, err := data.Get("kept"); err != nil || string(e.Value) != "two" {
		t.Fatalf("Get(kept) = %+v, %v", e, err)
	}
	if data.Len() != 1 {
		t.Fatalf("Len = %d, want 1", data.Len())
	}
}

func TestHiddenARestartJudgesATombstoneByTheLoggedInstant(t *testing.T) {
	// the second run has a retention of its own (an hour, or none): it must not matter
	for _, retention := range []time.Duration{time.Hour, 0} {
		data := hiddenRestart(t, hiddenStart.Add(9*time.Minute), retention)
		if _, err := data.Get("a"); !errors.Is(err, store.ErrDeleted) {
			t.Fatalf("retention %v: Get = %v, want store.ErrDeleted", retention, err)
		}
		data = hiddenRestart(t, hiddenStart.Add(10*time.Minute), retention)
		if _, err := data.Get("a"); !errors.Is(err, store.ErrNotFound) || errors.Is(err, store.ErrDeleted) {
			t.Fatalf("retention %v: Get at the instant = %v, want ErrNotFound only", retention, err)
		}
		if !data.Restore(store.Entry{Key: "a", Value: []byte("old"), Version: 1}) {
			t.Fatalf("retention %v: a tombstone that is gone held an older write back", retention)
		}
	}
}

func TestHiddenARestartLongAfterTheTombstoneIsGoneKeepsNothing(t *testing.T) {
	data := hiddenRestart(t, hiddenStart.Add(24*time.Hour), 10*time.Minute)
	if _, err := data.Get("a"); errors.Is(err, store.ErrDeleted) {
		t.Fatal("a tombstone whose instant is long past came back after the restart")
	}
	if n := data.Tombstones(); n != 0 {
		t.Fatalf("Tombstones = %d, want 0", n)
	}
}

func TestHiddenARestartKeepsTheVersionsAndTheWriteContinuesAfterThem(t *testing.T) {
	data := hiddenRestart(t, hiddenStart.Add(time.Minute), 10*time.Minute)
	if data.Version() != 3 {
		t.Fatalf("Version = %d, want 3 (two sets and a delete)", data.Version())
	}
	e, err := data.Set("a", []byte("again"), 0)
	if err != nil || e.Version != 4 {
		t.Fatalf("Set = %+v, %v, want version 4", e, err)
	}
}

func TestHiddenAStoreOpenedWithoutRetentionLogsNoInstant(t *testing.T) {
	dir := t.TempDir()
	log := hiddenLog(t, dir)
	data, err := openStore(hiddenConfig(0), log, func() time.Time { return hiddenStart }, nil)
	if err != nil {
		t.Fatal(err)
	}
	data.Set("a", []byte("one"), time.Hour)
	data.Delete("a")
	log.Close()
	log = hiddenLog(t, dir)
	defer log.Close()
	var deletes []wal.Record
	if err := log.Replay(func(r wal.Record) error {
		if r.Op == wal.OpDelete {
			deletes = append(deletes, r)
		}
		return nil
	}); err != nil || len(deletes) != 1 || !deletes[0].ExpiresAt.IsZero() {
		t.Fatalf("delete records = %+v, %v, want one with a zero ExpiresAt", deletes, err)
	}
}
