// Command kvd runs the key-value server.
package main

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"sort"
	"time"

	"kvd.example/kvd/internal/auth"
	"kvd.example/kvd/internal/config"
	"kvd.example/kvd/internal/limiter"
	"kvd.example/kvd/internal/metrics"
	"kvd.example/kvd/internal/server"
	"kvd.example/kvd/internal/store"
	"kvd.example/kvd/internal/wal"
)

func main() {
	if err := run(os.Args[1:], os.Stdout, os.Stderr); err != nil {
		fmt.Fprintln(os.Stderr, "kvd:", err)
		os.Exit(1)
	}
}

func usage(out io.Writer) {
	fmt.Fprintln(out, "usage: kvd [-config file]")
	fmt.Fprintln(out, "\nsettings (in the file as `key = value`, or in the environment as KVD_<KEY>):")
	help := config.Help()
	keys := append([]string(nil), config.Keys()...)
	sort.Strings(keys)
	for _, key := range keys {
		fmt.Fprintf(out, "  %-20s %s\n", key, help[key])
	}
}

func run(args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("kvd", flag.ContinueOnError)
	fs.SetOutput(stderr)
	fs.Usage = func() { usage(stderr) }
	path := fs.String("config", "", "settings file")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	cfg, err := load(*path)
	if err != nil {
		return err
	}
	level := slog.LevelInfo
	_ = level.UnmarshalText([]byte(cfg.LogLevel))
	logger := slog.New(slog.NewTextHandler(stdout, &slog.HandlerOptions{Level: level}))

	log, err := wal.Open(cfg.WALDir, wal.Options{SegmentBytes: cfg.WALSegmentBytes, Sync: cfg.WALSync})
	if err != nil {
		return err
	}
	defer log.Close()
	data, err := openStore(cfg, log, nil, logger)
	if err != nil {
		return err
	}

	deps := server.Deps{Config: cfg, Store: data, Metrics: metrics.NewRegistry(), Logger: logger}
	if cfg.TokensFile != "" {
		a := auth.New(store.New())
		if err := loadTokens(cfg.TokensFile, a); err != nil {
			return err
		}
		deps.Auth = a
	}
	if cfg.RateLimit > 0 {
		deps.Limiter = limiter.New(cfg.RateLimit, cfg.RateBurst, nil)
	}
	logger.Info("listening", "addr", cfg.Listen, "keys", data.Len())
	httpServer := &http.Server{Addr: cfg.Listen, Handler: server.New(deps), ReadHeaderTimeout: 5 * time.Second}
	return httpServer.ListenAndServe()
}

// openStore builds the store of a process: it keeps tombstones as cfg says, replays log into it, and then appends every change to log.
// A nil clock is the wall clock; a nil logger drops the messages.
func openStore(cfg config.Config, log *wal.Log, clock store.Clock, logger *slog.Logger) (*store.Store, error) {
	opts := []store.Option{store.WithTombstoneRetention(cfg.TombstoneRetention)}
	if clock != nil {
		opts = append(opts, store.WithClock(clock))
	}
	data := store.New(opts...)
	if err := log.Replay(func(r wal.Record) error {
		if r.Op == wal.OpSet {
			data.Restore(store.Entry{Key: r.Key, Value: r.Value, Version: r.Version, ExpiresAt: r.ExpiresAt})
		} else {
			data.Forget(r.Key, r.Version)
		}
		return nil
	}); err != nil {
		return nil, err
	}
	data.OnWrite(func(e store.Entry, deleted bool) {
		op := wal.OpSet
		if deleted {
			op = wal.OpDelete
		}
		if err := log.Append(wal.Record{Op: op, Key: e.Key, Value: e.Value, Version: e.Version, ExpiresAt: e.ExpiresAt}); err != nil && logger != nil {
			logger.Error("write-ahead log append failed", "key", e.Key, "error", err)
		}
	})
	return data, nil
}

func load(path string) (config.Config, error) {
	cfg := config.Default()
	if path != "" {
		f, err := os.Open(path)
		if err != nil {
			return cfg, err
		}
		defer f.Close()
		if cfg, err = config.Parse(f); err != nil {
			return cfg, err
		}
	}
	return cfg.ApplyEnv(os.LookupEnv)
}

func loadTokens(path string, a *auth.Authenticator) error {
	text, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	for i, line := range splitLines(string(text)) {
		if line == "" {
			continue
		}
		if err := a.Issue(line, fmt.Sprintf("token-%d", i+1), 0); err != nil {
			return err
		}
	}
	return nil
}

func splitLines(text string) []string {
	var lines []string
	start := 0
	for i := 0; i < len(text); i++ {
		if text[i] == '\n' {
			lines = append(lines, trim(text[start:i]))
			start = i + 1
		}
	}
	return append(lines, trim(text[start:]))
}

func trim(s string) string {
	for len(s) > 0 && (s[len(s)-1] == '\r' || s[len(s)-1] == ' ') {
		s = s[:len(s)-1]
	}
	return s
}
