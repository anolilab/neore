package wal

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"

	"example.invalid/wirefmt"
)

const segmentPrefix = "seg-"
const segmentSuffix = ".log"

// Log is an append-only, segmented write-ahead log in one directory.
type Log struct {
	mu      sync.Mutex
	dir     string
	opts    Options
	current *os.File
	size    int64
	index   int
}

// Open opens (creating it when needed) the log in dir and positions it after the last segment.
func Open(dir string, opts Options) (*Log, error) {
	if opts.SegmentBytes <= 0 {
		return nil, errors.New("wal: segment size must be positive")
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}
	if err := os.Remove(filepath.Join(dir, compactTemp)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	l := &Log{dir: dir, opts: opts}
	segments, err := l.segments()
	if err != nil {
		return nil, err
	}
	if len(segments) > 0 {
		l.index = segments[len(segments)-1]
	}
	if err := l.openSegment(l.index); err != nil {
		return nil, err
	}
	return l, nil
}

func segmentName(index int) string {
	return fmt.Sprintf("%s%06d%s", segmentPrefix, index, segmentSuffix)
}

func (l *Log) segments() ([]int, error) {
	entries, err := os.ReadDir(l.dir)
	if err != nil {
		return nil, err
	}
	var indexes []int
	for _, e := range entries {
		name := e.Name()
		if !strings.HasPrefix(name, segmentPrefix) || !strings.HasSuffix(name, segmentSuffix) {
			continue
		}
		n, err := strconv.Atoi(strings.TrimSuffix(strings.TrimPrefix(name, segmentPrefix), segmentSuffix))
		if err != nil {
			continue
		}
		indexes = append(indexes, n)
	}
	sort.Ints(indexes)
	return indexes, nil
}

func (l *Log) openSegment(index int) error {
	f, err := os.OpenFile(filepath.Join(l.dir, segmentName(index)), os.O_CREATE|os.O_RDWR|os.O_APPEND, 0o644)
	if err != nil {
		return err
	}
	info, err := f.Stat()
	if err != nil {
		f.Close()
		return err
	}
	if l.current != nil {
		l.current.Close()
	}
	l.current, l.size, l.index = f, info.Size(), index
	return nil
}

// Append writes r to the log and, with Options.Sync, waits until it is on disk.
func (l *Log) Append(r Record) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	body := r.Encode()
	if l.size > 0 && l.size+int64(len(body))+8 > l.opts.SegmentBytes {
		if err := l.openSegment(l.index + 1); err != nil {
			return err
		}
	}
	if err := wirefmt.WriteFrame(l.current, body); err != nil {
		return err
	}
	l.size += int64(len(body)) + 8
	if l.opts.Sync {
		return l.current.Sync()
	}
	return nil
}

// Replay calls fn for every record of every segment in order. A torn last frame (the process died mid-write) ends the replay without an error.
func (l *Log) Replay(fn func(Record) error) error {
	l.mu.Lock()
	indexes, err := l.segments()
	l.mu.Unlock()
	if err != nil {
		return err
	}
	for _, index := range indexes {
		f, err := os.Open(filepath.Join(l.dir, segmentName(index)))
		if err != nil {
			return err
		}
		err = replayFile(f, fn)
		f.Close()
		if err != nil {
			return err
		}
	}
	return nil
}

func replayFile(f *os.File, fn func(Record) error) error {
	r := bufio.NewReader(f)
	for {
		body, err := wirefmt.ReadFrame(r)
		if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("wal: %s: %w", filepath.Base(f.Name()), err)
		}
		rec, err := Decode(body)
		if err != nil {
			return fmt.Errorf("wal: %s: %w", filepath.Base(f.Name()), err)
		}
		if err := fn(rec); err != nil {
			return err
		}
	}
}

// Segments returns how many segment files the log has.
func (l *Log) Segments() (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	indexes, err := l.segments()
	return len(indexes), err
}

// Close closes the current segment.
func (l *Log) Close() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.current == nil {
		return nil
	}
	err := l.current.Close()
	l.current = nil
	return err
}
