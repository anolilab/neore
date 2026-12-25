package replica

import "testing"

func TestHiddenBatchSizeSuffixesIgnoreCase(t *testing.T) {
	cases := map[string]int64{"256KiB": 256 << 10, "256KIB": 256 << 10, "1MiB": 1 << 20, "1Mib": 1 << 20, "5KB": 5000, "5Kb": 5000, "2MB": 2_000_000, "7K": 7000, "3M": 3_000_000, "10B": 10, "64 KiB": 64 << 10}
	for text, want := range cases {
		got, err := ParseBatchSize(text)
		if err != nil || got != want {
			t.Errorf("ParseBatchSize(%q) = %d, %v; want %d", text, got, err, want)
		}
	}
}

func TestHiddenBatchSizeStillRejectsJunk(t *testing.T) {
	for _, text := range []string{"", "0KiB", "-1MiB", "KiB", "ten"} {
		if _, err := ParseBatchSize(text); err == nil {
			t.Errorf("ParseBatchSize(%q) accepted a bad size", text)
		}
	}
}
