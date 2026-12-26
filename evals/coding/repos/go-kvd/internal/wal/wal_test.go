package wal

import (
	"testing"
	"time"
)

func TestRecordRoundTrip(t *testing.T) {
	in := Record{Op: OpSet, Key: "alpha", Value: []byte("beta"), Version: 7, ExpiresAt: time.Date(2027, 3, 4, 5, 6, 7, 0, time.UTC)}
	out, err := Decode(in.Encode())
	if err != nil {
		t.Fatal(err)
	}
	if out.Key != "alpha" || string(out.Value) != "beta" || out.Version != 7 || !out.ExpiresAt.Equal(in.ExpiresAt) || out.Op != OpSet {
		t.Fatalf("round trip changed the record: %+v", out)
	}
}

func TestDecodeRejectsGarbage(t *testing.T) {
	for _, body := range [][]byte{nil, {1}, {9, 1, 0, 0, 0}, {1, 0x80}} {
		if _, err := Decode(body); err == nil {
			t.Fatalf("Decode(%v) accepted garbage", body)
		}
	}
}

func TestAppendReplay(t *testing.T) {
	dir := t.TempDir()
	l, err := Open(dir, Options{SegmentBytes: 1 << 20, Sync: false})
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 5; i++ {
		if err := l.Append(Record{Op: OpSet, Key: "k", Value: []byte{byte('a' + i)}, Version: uint64(i + 1)}); err != nil {
			t.Fatal(err)
		}
	}
	l.Close()

	l2, err := Open(dir, DefaultOptions())
	if err != nil {
		t.Fatal(err)
	}
	defer l2.Close()
	var versions []uint64
	if err := l2.Replay(func(r Record) error { versions = append(versions, r.Version); return nil }); err != nil {
		t.Fatal(err)
	}
	if len(versions) != 5 || versions[4] != 5 {
		t.Fatalf("replayed %v", versions)
	}
}

func TestSegmentsRoll(t *testing.T) {
	dir := t.TempDir()
	l, err := Open(dir, Options{SegmentBytes: 64, Sync: false})
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	for i := 0; i < 10; i++ {
		if err := l.Append(Record{Op: OpSet, Key: "key", Value: []byte("0123456789"), Version: uint64(i)}); err != nil {
			t.Fatal(err)
		}
	}
	n, err := l.Segments()
	if err != nil || n < 3 {
		t.Fatalf("segments = %d, %v; want at least 3", n, err)
	}
	count := 0
	l.Replay(func(Record) error { count++; return nil })
	if count != 10 {
		t.Fatalf("replayed %d of 10 records", count)
	}
}

func TestParseSegmentSize(t *testing.T) {
	cases := map[string]int64{"1024": 1024, "64mib": 64 << 20, "2gib": 2 << 30, "5kb": 5000, "7m": 7_000_000, "100b": 100}
	for text, want := range cases {
		got, err := ParseSegmentSize(text)
		if err != nil || got != want {
			t.Errorf("ParseSegmentSize(%q) = %d, %v; want %d", text, got, err, want)
		}
	}
	for _, text := range []string{"", "0", "-4mib", "mib", "ten"} {
		if _, err := ParseSegmentSize(text); err == nil {
			t.Errorf("ParseSegmentSize(%q) accepted a bad size", text)
		}
	}
}
