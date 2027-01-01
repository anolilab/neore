// Package store is kvd's in-memory key-value map: versioned entries with an optional expiry.
package store

import (
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"
)

// ErrNotFound is returned for a key that is absent or has expired.
var ErrNotFound = errors.New("store: key not found")

// ErrDeleted is returned for a key that was deleted and whose tombstone is still in force. It is also an ErrNotFound: errors.Is(err, ErrNotFound) holds for it,
// and errors.Is(err, ErrDeleted) tells it apart from a key that never existed or has expired.
var ErrDeleted = fmt.Errorf("store: key was deleted: %w", ErrNotFound)

// ErrKeyEmpty is returned when a key is the empty string.
var ErrKeyEmpty = errors.New("store: empty key")

// Entry is one stored value.
type Entry struct {
	Key       string
	Value     []byte
	Version   uint64
	ExpiresAt time.Time // zero means the entry never expires; for a tombstone, the instant it is gone
	Deleted   bool      // a tombstone: the key was deleted at Version, and an older write must not bring it back
}

// Expired reports whether the entry is past its expiry at now.
func (e Entry) Expired(now time.Time) bool {
	return !e.ExpiresAt.IsZero() && !now.Before(e.ExpiresAt)
}

// Clock supplies the current time; tests replace it.
type Clock func() time.Time

// Store is a concurrency-safe map of entries.
type Store struct {
	mu        sync.RWMutex
	data      map[string]Entry
	clock     Clock
	version   uint64
	onWrite   []func(Entry, bool)
	retention time.Duration
}

// Option configures a Store.
type Option func(*Store)

// WithClock replaces the time source.
func WithClock(c Clock) Option { return func(s *Store) { s.clock = c } }

// WithTombstoneRetention makes a Delete leave a tombstone for d. Zero (the default) keeps none.
func WithTombstoneRetention(d time.Duration) Option { return func(s *Store) { s.retention = d } }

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
	if !ok || e.Expired(s.clock()) {
		return Entry{}, ErrNotFound
	}
	if e.Deleted {
		return Entry{}, ErrDeleted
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

// Delete removes key. It returns ErrNotFound when the key is absent, expired or already deleted. With a tombstone retention it leaves a tombstone, and the entry
// the hooks get carries the instant the tombstone is gone in ExpiresAt (zero when none is kept).
func (s *Store) Delete(key string) error {
	s.mu.Lock()
	now := s.clock()
	e, ok := s.data[key]
	if !ok || e.Deleted || e.Expired(now) {
		if ok && e.Expired(now) {
			delete(s.data, key)
		}
		s.mu.Unlock()
		return ErrNotFound
	}
	delete(s.data, key)
	s.version++
	e.Version = s.version
	e.ExpiresAt = time.Time{}
	if s.retention > 0 {
		e.ExpiresAt = now.Add(s.retention)
		s.data[key] = Entry{Key: key, Version: e.Version, ExpiresAt: e.ExpiresAt, Deleted: true}
	}
	hooks := s.onWrite
	s.mu.Unlock()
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
		if strings.HasPrefix(k, prefix) && !e.Deleted && !e.Expired(now) {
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
		if !e.Deleted && !e.Expired(now) {
			n++
		}
	}
	return n
}

// Tombstones returns the number of tombstones in force.
func (s *Store) Tombstones() int {
	s.mu.RLock()
	defer s.mu.RUnlock()
	now := s.clock()
	n := 0
	for _, e := range s.data {
		if e.Deleted && !e.Expired(now) {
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
