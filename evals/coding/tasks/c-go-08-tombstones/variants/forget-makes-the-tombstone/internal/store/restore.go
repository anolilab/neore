package store

// Restore puts an entry back exactly as it was logged, keeping its version and expiry. It is for replaying a log and for followers:
// an entry whose version is not newer than the stored one is ignored, and Restore reports whether it took effect.
// A Deleted entry is a logged delete: it leaves a tombstone until its ExpiresAt, or only removes the key when that is zero or already past.
// A tombstone that is gone holds nothing back.
func (s *Store) Restore(e Entry) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.clock()
	if current, ok := s.data[e.Key]; ok && current.Version >= e.Version && !(current.Deleted && current.Expired(now)) {
		return false
	}
	if e.Version > s.version {
		s.version = e.Version
	}
	if e.Deleted && (e.ExpiresAt.IsZero() || e.Expired(now)) {
		delete(s.data, e.Key)
		return true
	}
	s.data[e.Key] = e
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
	if s.retention > 0 {
		s.data[key] = Entry{Key: key, Version: version, ExpiresAt: s.clock().Add(s.retention), Deleted: true}
	}
	if version > s.version {
		s.version = version
	}
	return true
}
