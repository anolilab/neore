package wal

import (
	"os"
	"path/filepath"
	"sort"
	"time"

	"example.invalid/wirefmt"
)

// compactTemp is the file a compaction writes before it puts the result in place.
const compactTemp = "seg-000000.log.new"

func (l *Log) fault(step string) error {
	if l.opts.Fault == nil {
		return nil
	}
	return l.opts.Fault(step)
}

// Compact rewrites the log: every segment that exists when it starts is replaced by one compacted segment that holds what is still live at now.
// Writes made while it runs go to a segment that is started first and are not touched.
func (l *Log) Compact(now time.Time) error {
	l.mu.Lock()
	covered, err := l.segments()
	if err == nil {
		err = l.openSegment(l.index + 1)
	}
	l.mu.Unlock()
	if err != nil {
		return err
	}
	if err := l.fault("rolled"); err != nil {
		return err
	}

	latest := map[string]Record{}
	var top Record
	for _, index := range covered {
		f, err := os.Open(filepath.Join(l.dir, segmentName(index)))
		if err != nil {
			return err
		}
		err = replayFile(f, func(r Record) error {
			if cur, ok := latest[r.Key]; !ok || r.Version > cur.Version {
				latest[r.Key] = r
			}
			if r.Version > top.Version {
				top = r
			}
			return nil
		})
		f.Close()
		if err != nil {
			return err
		}
	}
	var kept []Record
	for _, r := range latest {
		if r.Op == OpSet && (r.ExpiresAt.IsZero() || now.Before(r.ExpiresAt)) {
			kept = append(kept, r)
		}
	}
	if top.Version > 0 {
		if _, ok := latest[top.Key]; ok && !(top.Op == OpSet && (top.ExpiresAt.IsZero() || now.Before(top.ExpiresAt))) {
			kept = append(kept, top)
		}
	}
	sort.Slice(kept, func(i, j int) bool { return kept[i].Version < kept[j].Version })

	temp := filepath.Join(l.dir, compactTemp)
	f, err := os.Create(temp)
	if err != nil {
		return err
	}
	for _, r := range kept {
		if err = wirefmt.WriteFrame(f, r.Encode()); err == nil {
			err = l.fault("writing")
		}
		if err != nil {
			f.Close()
			return err
		}
	}
	if err = f.Sync(); err == nil {
		err = f.Close()
	}
	if err != nil {
		return err
	}
	if err := l.fault("written"); err != nil {
		return err
	}
	if err := os.Rename(temp, filepath.Join(l.dir, segmentName(covered[0]))); err != nil {
		return err
	}
	if err := l.fault("installed"); err != nil {
		return err
	}
	for _, index := range covered[1:] {
		if err := os.Remove(filepath.Join(l.dir, segmentName(index))); err != nil {
			return err
		}
		if err := l.fault("removed"); err != nil {
			return err
		}
	}
	return nil
}
