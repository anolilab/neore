// Command kvctl runs offline operations on a kvd data directory: dump the log, load a dump, show statistics.
//
//	kvctl stats -wal data/wal
//	kvctl dump  -wal data/wal [-prefix user/]
//	kvctl check -wal data/wal
//	kvctl compact -wal data/wal [-now 2026-03-01T12:00:00Z]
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
		return fmt.Errorf("usage: kvctl stats|dump|check|compact -wal <dir>")
	}
	fs := flag.NewFlagSet(args[0], flag.ContinueOnError)
	dir := fs.String("wal", "data/wal", "write-ahead log directory")
	prefix := fs.String("prefix", "", "dump only keys with this prefix")
	nowText := fs.String("now", "", "compact: the instant at which entries are judged, an RFC 3339 time (default: the current time)")
	if err := fs.Parse(args[1:]); err != nil {
		return err
	}
	if args[0] == "compact" {
		return compact(*dir, *nowText, out)
	}
	data, records, err := replay(*dir, time.Now)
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

// compact rewrites the log in dir so that it holds only what is live at the instant nowText names (the current time when it is empty).
func compact(dir, nowText string, out io.Writer) error {
	now := time.Now()
	if nowText != "" {
		var err error
		if now, err = time.Parse(time.RFC3339Nano, nowText); err != nil {
			return fmt.Errorf("-now %q is not an RFC 3339 time", nowText)
		}
	}
	data, _, err := replay(dir, func() time.Time { return now })
	if err != nil {
		return err
	}
	log, err := wal.Open(dir, wal.DefaultOptions())
	if err != nil {
		return err
	}
	defer log.Close()
	before, err := log.Segments()
	if err != nil {
		return err
	}
	if err := log.Compact(now); err != nil {
		return err
	}
	after, err := log.Segments()
	if err != nil {
		return err
	}
	fmt.Fprintf(out, "compacted: %d live keys, %d segments before, %d after\n", data.Len(), before, after)
	return nil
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
