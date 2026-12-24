// Command kvctl runs offline operations on a kvd data directory: dump the log, load a dump, show statistics.
//
//	kvctl stats -wal data/wal
//	kvctl dump  -wal data/wal [-prefix user/]
//	kvctl check -wal data/wal
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"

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
		return fmt.Errorf("usage: kvctl stats|dump|check -wal <dir>")
	}
	fs := flag.NewFlagSet(args[0], flag.ContinueOnError)
	dir := fs.String("wal", "data/wal", "write-ahead log directory")
	prefix := fs.String("prefix", "", "dump only keys with this prefix")
	if err := fs.Parse(args[1:]); err != nil {
		return err
	}
	data, records, err := replay(*dir)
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

func replay(dir string) (*store.Store, int, error) {
	log, err := wal.Open(dir, wal.DefaultOptions())
	if err != nil {
		return nil, 0, err
	}
	defer log.Close()
	data := store.New()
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
