// Package wirefmt is a small framing library: length-prefixed, checksummed records
// and variable-length integers. It is vendored into kvd and must not be edited.
package wirefmt

import (
	"encoding/binary"
	"errors"
	"hash/crc32"
	"io"
)

// Version is the library version this tree vendors.
const Version = "1.4.0"

// ErrChecksum is returned when a frame body does not match its checksum.
var ErrChecksum = errors.New("wirefmt: checksum mismatch")

// ErrTooLarge is returned when a frame announces a body larger than the limit.
var ErrTooLarge = errors.New("wirefmt: frame too large")

// MaxFrame is the largest frame body the reader accepts.
const MaxFrame = 16 << 20

var table = crc32.MakeTable(crc32.Castagnoli)

// AppendUvarint appends v in the usual 7-bit group encoding.
func AppendUvarint(dst []byte, v uint64) []byte { return binary.AppendUvarint(dst, v) }

// Uvarint decodes one value and reports how many bytes it used (0 when buf is short).
func Uvarint(buf []byte) (uint64, int) {
	v, n := binary.Uvarint(buf)
	if n <= 0 {
		return 0, 0
	}
	return v, n
}

// AppendBytes appends a length-prefixed byte string.
func AppendBytes(dst, b []byte) []byte {
	dst = AppendUvarint(dst, uint64(len(b)))
	return append(dst, b...)
}

// Bytes reads a length-prefixed byte string and returns it with the rest of buf.
func Bytes(buf []byte) (value, rest []byte, err error) {
	n, used := Uvarint(buf)
	if used == 0 || uint64(len(buf)-used) < n {
		return nil, nil, io.ErrUnexpectedEOF
	}
	return buf[used : used+int(n)], buf[used+int(n):], nil
}

// WriteFrame writes body as one frame: 4 bytes length, 4 bytes checksum, body.
func WriteFrame(w io.Writer, body []byte) error {
	if len(body) > MaxFrame {
		return ErrTooLarge
	}
	var head [8]byte
	binary.BigEndian.PutUint32(head[:4], uint32(len(body)))
	binary.BigEndian.PutUint32(head[4:], crc32.Checksum(body, table))
	if _, err := w.Write(head[:]); err != nil {
		return err
	}
	_, err := w.Write(body)
	return err
}

// ReadFrame reads one frame. It returns io.EOF only at a clean frame boundary.
func ReadFrame(r io.Reader) ([]byte, error) {
	var head [8]byte
	if _, err := io.ReadFull(r, head[:]); err != nil {
		return nil, err
	}
	n := binary.BigEndian.Uint32(head[:4])
	if n > MaxFrame {
		return nil, ErrTooLarge
	}
	body := make([]byte, n)
	if _, err := io.ReadFull(r, body); err != nil {
		if errors.Is(err, io.EOF) {
			err = io.ErrUnexpectedEOF
		}
		return nil, err
	}
	if crc32.Checksum(body, table) != binary.BigEndian.Uint32(head[4:]) {
		return nil, ErrChecksum
	}
	return body, nil
}
