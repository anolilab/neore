package main

import (
	"bytes"
	"strings"
	"testing"
)

func TestHiddenHelpListsTheNewKey(t *testing.T) {
	var out, errOut bytes.Buffer
	if err := run([]string{"-h"}, &out, &errOut); err != nil {
		t.Fatal(err)
	}
	text := out.String() + errOut.String()
	if !strings.Contains(text, "wal_fsync") || strings.Contains(text, "wal_sync") {
		t.Fatalf("help text:\n%s", text)
	}
}
