package wal

import "testing"

func TestHiddenSegmentSizeSuffixesIgnoreCase(t *testing.T) {
	cases := map[string]int64{"4KiB": 4 << 10, "4KIB": 4 << 10, "64MiB": 64 << 20, "64Mib": 64 << 20, "1GiB": 1 << 30, "5KB": 5000, "5Kb": 5000, "7M": 7_000_000, "9G": 9_000_000_000, "100B": 100, " 2 MiB ": 2 << 20}
	for text, want := range cases {
		got, err := ParseSegmentSize(text)
		if err != nil || got != want {
			t.Errorf("ParseSegmentSize(%q) = %d, %v; want %d", text, got, err, want)
		}
	}
}

func TestHiddenSegmentSizeStillRejectsJunk(t *testing.T) {
	for _, text := range []string{"", "0KiB", "-1MiB", "MiB", "ten", "1.5GiB"} {
		if _, err := ParseSegmentSize(text); err == nil {
			t.Errorf("ParseSegmentSize(%q) accepted a bad size", text)
		}
	}
}
