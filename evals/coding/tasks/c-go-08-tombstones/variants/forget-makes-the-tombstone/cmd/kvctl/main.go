// Command kvctl runs offline operations on a kvd data directory: dump the log, load a dump, show statistics.
//
//	kvctl stats -wal data/wal [-now 2026-03-01T12:00:00Z]
//	kvctl dump  -wal data/wal [-prefix user/] [-now 2026-03-01T12:00:00Z]
//	kvctl check -wal data/wal [-now 2026-03-01T12:00:00Z]
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"time"

	"kvd.example/kvd/internal/admin"
	"kvd.example/kvd/internal/store"
	"kvd.example/kvd/internal/wal"
)

func main() {
	if err := run(os.Args[1:], os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, "kvctl:", err)
		os.Exit(1)
	}
}

func run(args []string, out io.Writer) error {
	if len(args) == 0 {
		return fmt.Errorf("usage: kvctl stats|dump|check -wal <dir> [-now <RFC 3339 time>]")
	}
	fs := flag.NewFlagSet(args[0], flag.ContinueOnError)
	dir := fs.String("wal", "data/wal", "write-ahead log directory")
	prefix := fs.String("prefix", "", "dump only keys with this prefix")
	nowText := fs.String("now", "", "judge expiry and tombstones at this instant (RFC 3339); default the current time")
	if err := fs.Parse(args[1:]); err != nil {
		return err
	}
	clock := time.Now
	if *nowText != "" {
		now, err := time.Parse(time.RFC3339, *nowText)
		if err != nil {
			return fmt.Errorf("-now: %w", err)
		}
		clock = func() time.Time { return now }
	}
	data, records, err := replay(*dir, clock)
	if err != nil {
		return err
	}
	switch args[0] {
	case "stats":
		return json.NewEncoder(out).Encode(struct {
			admin.Stats
			Records int `json:"records"`
		}{admin.Collect(data), records})
	case "dump":
		_, err := admin.Dump(out, data, *prefix)
		return err
	case "check":
		fmt.Fprintf(out, "ok: %d records, %d live keys\n", records, data.Len())
		return nil
	}
	return fmt.Errorf("unknown command %q", args[0])
}

func replay(dir string, clock store.Clock) (*store.Store, int, error) {
	log, err := wal.Open(dir, wal.DefaultOptions())
	if err != nil {
		return nil, 0, err
	}
	defer log.Close()
	data := store.New(store.WithClock(clock))
	records := 0
	err = log.Replay(func(r wal.Record) error {
		records++
		if r.Op == wal.OpSet {
			data.Restore(store.Entry{Key: r.Key, Value: r.Value, Version: r.Version, ExpiresAt: r.ExpiresAt})
		} else {
			data.Forget(r.Key, r.Version)
		}
		return nil
	})
	return data, records, err
}
