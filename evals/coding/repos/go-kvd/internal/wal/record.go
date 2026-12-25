// Package wal is kvd's write-ahead log: every change is appended as a checksummed frame before it is acknowledged.
package wal

import (
	"errors"
	"fmt"
	"time"

	"example.invalid/wirefmt"
)

// Op is the kind of change a record carries.
type Op byte

const (
	// OpSet stores a value.
	OpSet Op = 1
	// OpDelete removes a key.
	OpDelete Op = 2
)

func (o Op) String() string {
	switch o {
	case OpSet:
		return "set"
	case OpDelete:
		return "delete"
	}
	return fmt.Sprintf("op(%d)", byte(o))
}

// Record is one logged change.
type Record struct {
	Op        Op
	Key       string
	Value     []byte
	Version   uint64
	ExpiresAt time.Time
}

// ErrBadRecord is returned when a frame body cannot be decoded.
var ErrBadRecord = errors.New("wal: malformed record")

// Encode returns the frame body of r.
func (r Record) Encode() []byte {
	body := []byte{byte(r.Op)}
	body = wirefmt.AppendUvarint(body, r.Version)
	var expires int64
	if !r.ExpiresAt.IsZero() {
		expires = r.ExpiresAt.UnixNano()
	}
	body = wirefmt.AppendUvarint(body, uint64(expires))
	body = wirefmt.AppendBytes(body, []byte(r.Key))
	body = wirefmt.AppendBytes(body, r.Value)
	return body
}

// Decode parses a frame body.
func Decode(body []byte) (Record, error) {
	if len(body) < 2 {
		return Record{}, ErrBadRecord
	}
	r := Record{Op: Op(body[0])}
	if r.Op != OpSet && r.Op != OpDelete {
		return Record{}, fmt.Errorf("%w: unknown op %d", ErrBadRecord, body[0])
	}
	rest := body[1:]
	version, n := wirefmt.Uvarint(rest)
	if n == 0 {
		return Record{}, ErrBadRecord
	}
	r.Version = version
	rest = rest[n:]
	expires, n := wirefmt.Uvarint(rest)
	if n == 0 {
		return Record{}, ErrBadRecord
	}
	if expires != 0 {
		r.ExpiresAt = time.Unix(0, int64(expires)).UTC()
	}
	rest = rest[n:]
	key, rest, err := wirefmt.Bytes(rest)
	if err != nil {
		return Record{}, ErrBadRecord
	}
	value, _, err := wirefmt.Bytes(rest)
	if err != nil {
		return Record{}, ErrBadRecord
	}
	r.Key = string(key)
	r.Value = append([]byte(nil), value...)
	return r, nil
}
