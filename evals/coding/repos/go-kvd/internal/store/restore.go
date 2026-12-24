package store

// Restore puts an entry back exactly as it was logged, keeping its version and expiry. It is for replaying a log and for followers:
// an entry whose version is not newer than the stored one is ignored, and Restore reports whether it took effect.
func (s *Store) Restore(e Entry) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if current, ok := s.data[e.Key]; ok && current.Version >= e.Version {
		return false
	}
	s.data[e.Key] = e
	if e.Version > s.version {
		s.version = e.Version
	}
	return true
}

// Forget removes a key without a hook or a version bump; it reports whether the key was there.
func (s *Store) Forget(key string, version uint64) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	current, ok := s.data[key]
	if !ok || current.Version > version {
		return false
	}
	delete(s.data, key)
	if version > s.version {
		s.version = version
	}
	return true
}
