package store

import "time"

// Sweep removes expired entries and returns how many it removed.
func (s *Store) Sweep() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.clock()
	removed := 0
	for k, e := range s.data {
		if !e.ExpiresAt.IsZero() && now.After(e.ExpiresAt) {
			delete(s.data, k)
			removed++
		}
	}
	return removed
}

// Touch moves the expiry of a live entry to ttl from now. A ttl of zero or less makes the entry permanent.
func (s *Store) Touch(key string, ttl time.Duration) error {
	e, err := s.Get(key)
	if err != nil {
		return err
	}
	_, err = s.Set(key, e.Value, ttl)
	return err
}

// Remaining returns how long a live entry has left, and false when it never expires.
func (s *Store) Remaining(key string) (time.Duration, bool, error) {
	e, err := s.Get(key)
	if err != nil {
		return 0, false, err
	}
	if e.ExpiresAt.IsZero() {
		return 0, false, nil
	}
	return e.ExpiresAt.Sub(s.clock()), true, nil
}
