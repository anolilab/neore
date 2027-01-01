package replica

import (
	"errors"
	"fmt"

	"kvd.example/kvd/internal/store"
	"kvd.example/kvd/internal/wal"
)

// Source supplies log records to a follower.
type Source interface {
	// Fetch returns records with a version above after, in order, holding at most about maxBytes of key and value data (and at least one record when any is due).
	Fetch(after uint64, maxBytes int64) ([]wal.Record, error)
}

// Follower applies a primary's records to its own store.
type Follower struct {
	store   *store.Store
	src     Source
	opts    Options
	applied uint64
}

// NewFollower returns a follower of src writing into s.
func NewFollower(s *store.Store, src Source, opts Options) *Follower {
	if opts.BatchBytes <= 0 {
		opts = DefaultOptions()
	}
	return &Follower{store: s, src: src, opts: opts, applied: s.Version()}
}

// Applied is the highest version the follower has applied.
func (f *Follower) Applied() uint64 { return f.applied }

// Apply applies one record. A record older than what the store already holds for the key is skipped.
func (f *Follower) Apply(r wal.Record) error {
	switch r.Op {
	case wal.OpSet:
		current, err := f.store.Get(r.Key)
		if err == nil && current.Version >= r.Version {
			break
		}
		if err != nil && !errors.Is(err, store.ErrNotFound) {
			return err
		}
		f.store.Restore(store.Entry{Key: r.Key, Value: r.Value, Version: r.Version, ExpiresAt: r.ExpiresAt})
	case wal.OpDelete:
		entry := store.Entry{Key: r.Key, Version: r.Version, ExpiresAt: r.ExpiresAt}
		entry.Deleted = true
		applied := f.store.Restore(entry)
		_ = applied
	default:
		return fmt.Errorf("replica: cannot apply %s", r.Op)
	}
	if r.Version > f.applied {
		f.applied = r.Version
	}
	return nil
}

// Sync fetches and applies batches until the source has nothing more, and returns how many records it applied.
func (f *Follower) Sync() (int, error) {
	total := 0
	for {
		batch, err := f.src.Fetch(f.applied, f.opts.BatchBytes)
		if err != nil {
			return total, err
		}
		if len(batch) == 0 {
			return total, nil
		}
		before := f.applied
		for _, r := range batch {
			if err := f.Apply(r); err != nil {
				return total, err
			}
			total++
		}
		if f.applied == before {
			return total, errors.New("replica: the source sent no record newer than what is applied")
		}
	}
}
