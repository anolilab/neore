// Package admin holds the operations kvdctl runs against a store: dump, load and statistics.
package admin

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"time"

	"kvd.example/kvd/internal/store"
)

// line is one entry of a dump, a JSON object per line.
type line struct {
	Key       string    `json:"key"`
	Value     []byte    `json:"value"`
	Version   uint64    `json:"version"`
	ExpiresAt time.Time `json:"expires_at,omitzero"`
}

// Dump writes every live entry whose key has the prefix as one JSON line, in key order, and returns how many it wrote.
func Dump(w io.Writer, s *store.Store, prefix string) (int, error) {
	enc := json.NewEncoder(w)
	n := 0
	for _, key := range s.Keys(prefix) {
		e, err := s.Get(key)
		if errors.Is(err, store.ErrNotFound) {
			continue // expired or removed since Keys looked
		}
		if err != nil {
			return n, err
		}
		if err := enc.Encode(line{Key: e.Key, Value: e.Value, Version: e.Version, ExpiresAt: e.ExpiresAt}); err != nil {
			return n, err
		}
		n++
	}
	return n, nil
}

// Load reads a dump into s and returns how many entries took effect (an entry not newer than the stored one is ignored).
func Load(r io.Reader, s *store.Store) (int, error) {
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 0, 64<<10), 16<<20)
	taken, lineNo := 0, 0
	for scanner.Scan() {
		lineNo++
		if len(scanner.Bytes()) == 0 {
			continue
		}
		var l line
		if err := json.Unmarshal(scanner.Bytes(), &l); err != nil {
			return taken, fmt.Errorf("admin: line %d: %w", lineNo, err)
		}
		if s.Restore(store.Entry{Key: l.Key, Value: l.Value, Version: l.Version, ExpiresAt: l.ExpiresAt}) {
			taken++
		}
	}
	return taken, scanner.Err()
}

// Stats summarises a store.
type Stats struct {
	Keys       int    `json:"keys"`
	Version    uint64 `json:"version"`
	Bytes      int    `json:"bytes"`
	WithExpiry int    `json:"with_expiry"`
	Tombstones int    `json:"tombstones"`
}

// Collect measures s.
func Collect(s *store.Store) Stats {
	st := Stats{Version: s.Version(), Tombstones: s.Tombstones()}
	for _, key := range s.Keys("") {
		e, err := s.Get(key)
		if err != nil {
			continue
		}
		st.Keys++
		st.Bytes += len(e.Key) + len(e.Value)
		if !e.ExpiresAt.IsZero() {
			st.WithExpiry++
		}
	}
	return st
}
