// Package store is kvd's in-memory key-value map: versioned entries with an optional expiry.
package store

import (
	"errors"
	"sort"
	"strings"
	"sync"
	"time"
)

// ErrNotFound is returned for a key that is absent or has expired.
var ErrNotFound = errors.New("store: key not found")

// ErrKeyEmpty is returned when a key is the empty string.
var ErrKeyEmpty = errors.New("store: empty key")

// Entry is one stored value.
type Entry struct {
	Key       string
	Value     []byte
	Version   uint64
	ExpiresAt time.Time // zero means the entry never expires
}

// Expired reports whether the entry is past its expiry at now.
func (e Entry) Expired(now time.Time) bool {
	return !e.ExpiresAt.IsZero() && !now.Before(e.ExpiresAt)
}

// Clock supplies the current time; tests replace it.
type Clock func() time.Time

// Store is a concurrency-safe map of entries.
type Store struct {
	mu      sync.RWMutex
	data    map[string]Entry
	clock   Clock
	version uint64
	onWrite []func(Entry, bool)
}

// Option configures a Store.
type Option func(*Store)

// WithClock replaces the time source.
func WithClock(c Clock) Option { return func(s *Store) { s.clock = c } }

// New returns an empty store.
func New(opts ...Option) *Store {
	s := &Store{data: map[string]Entry{}, clock: time.Now}
	for _, opt := range opts {
		opt(s)
	}
	return s
}

// OnWrite registers a hook called after every change; deleted is true for a removal.
func (s *Store) OnWrite(hook func(e Entry, deleted bool)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.onWrite = append(s.onWrite, hook)
}

// Get returns the live entry for key, or ErrNotFound.
func (s *Store) Get(key string) (Entry, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	e, ok := s.data[key]
	if !ok || e.due(s.clock()) {
		return Entry{}, ErrNotFound
	}
	return e, nil
}

// Set stores value under key. A ttl of zero or less means the entry never expires.
func (s *Store) Set(key string, value []byte, ttl time.Duration) (Entry, error) {
	if key == "" {
		return Entry{}, ErrKeyEmpty
	}
	s.mu.Lock()
	s.version++
	e := Entry{Key: key, Value: append([]byte(nil), value...), Version: s.version}
	if ttl > 0 {
		e.ExpiresAt = s.clock().Add(ttl)
	}
	s.data[key] = e
	hooks := s.onWrite
	s.mu.Unlock()
	for _, hook := range hooks {
		hook(e, false)
	}
	return e, nil
}

// Delete removes key. It returns ErrNotFound when the key is absent or expired.
func (s *Store) Delete(key string) error {
	s.mu.Lock()
	e, ok := s.data[key]
	if !ok || e.due(s.clock()) {
		delete(s.data, key)
		s.mu.Unlock()
		return ErrNotFound
	}
	delete(s.data, key)
	s.version++
	hooks := s.onWrite
	s.mu.Unlock()
	e.Version = s.version
	for _, hook := range hooks {
		hook(e, true)
	}
	return nil
}

// Keys returns the live keys with the given prefix in sorted order.
func (s *Store) Keys(prefix string) []string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	now := s.clock()
	keys := make([]string, 0, len(s.data))
	for k, e := range s.data {
		if strings.HasPrefix(k, prefix) && !e.due(now) {
			keys = append(keys, k)
		}
	}
	sort.Strings(keys)
	return keys
}

// Len returns the number of live entries.
func (s *Store) Len() int {
	s.mu.RLock()
	defer s.mu.RUnlock()
	now := s.clock()
	n := 0
	for _, e := range s.data {
		if !e.due(now) {
			n++
		}
	}
	return n
}

// Version returns the highest version handed out so far.
func (s *Store) Version() uint64 {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.version
}

// due says whether the entry's time is up at now: from its expiry instant on.
func (e Entry) due(now time.Time) bool {
	return !e.ExpiresAt.IsZero() && !now.Before(e.ExpiresAt)
}
