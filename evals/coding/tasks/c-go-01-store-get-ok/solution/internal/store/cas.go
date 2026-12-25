package store

import (
	"errors"
	"time"
)

// ErrConflict is returned by CompareAndSet when the stored version is not the expected one.
var ErrConflict = errors.New("store: version conflict")

// CompareAndSet stores value only when the live entry's version equals expect (zero means the key must be absent).
func (s *Store) CompareAndSet(key string, value []byte, ttl time.Duration, expect uint64) (Entry, error) {
	current, ok := s.Get(key)
	switch {
	case !ok:
		if expect != 0 {
			return Entry{}, ErrConflict
		}
	case current.Version != expect:
		return Entry{}, ErrConflict
	}
	return s.Set(key, value, ttl)
}

// Increment adds delta to the decimal counter stored under key, creating it at zero, and returns the new value.
func (s *Store) Increment(key string, delta int64) (int64, error) {
	var n int64
	if e, ok := s.Get(key); ok {
		parsed, valid := parseInt(string(e.Value))
		if !valid {
			return 0, errors.New("store: value is not a counter")
		}
		n = parsed
	}
	n += delta
	if _, err := s.Set(key, []byte(formatInt(n)), 0); err != nil {
		return 0, err
	}
	return n, nil
}

func parseInt(text string) (int64, bool) {
	if text == "" {
		return 0, false
	}
	neg := text[0] == '-'
	if neg {
		text = text[1:]
	}
	if text == "" {
		return 0, false
	}
	var n int64
	for _, c := range text {
		if c < '0' || c > '9' {
			return 0, false
		}
		n = n*10 + int64(c-'0')
	}
	if neg {
		n = -n
	}
	return n, true
}

func formatInt(n int64) string {
	if n == 0 {
		return "0"
	}
	neg := n < 0
	if neg {
		n = -n
	}
	var digits []byte
	for n > 0 {
		digits = append([]byte{byte('0' + n%10)}, digits...)
		n /= 10
	}
	if neg {
		digits = append([]byte{'-'}, digits...)
	}
	return string(digits)
}
