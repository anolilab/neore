package server

import (
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"kvd.example/kvd/internal/store"
)

// lookup reads a live entry; every handler that reads a key goes through it.
func (s *Server) lookup(key string) (store.Entry, error) { return s.store.Get(key) }

func (s *Server) getKey(w http.ResponseWriter, r *http.Request) {
	key := r.PathValue("key")
	if !s.permits(r, key) {
		s.deny(w)
		return
	}
	if reserved(key) {
		s.metrics.Counter("misses").Inc()
		fail(w, http.StatusNotFound, "no such key")
		return
	}
	e, err := s.lookup(key)
	if errors.Is(err, store.ErrNotFound) {
		s.metrics.Counter("misses").Inc()
		fail(w, http.StatusNotFound, "no such key")
		return
	}
	if err != nil {
		fail(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.metrics.Counter("hits").Inc()
	setEntryHeaders(w, e)
	w.Header().Set("Content-Type", "application/octet-stream")
	_, _ = w.Write(e.Value)
}

func (s *Server) headKey(w http.ResponseWriter, r *http.Request) {
	key := r.PathValue("key")
	if !s.permits(r, key) {
		s.metrics.Counter("forbidden").Inc()
		w.WriteHeader(http.StatusForbidden)
		return
	}
	if reserved(key) {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	e, err := s.lookup(key)
	if errors.Is(err, store.ErrNotFound) {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		return
	}
	setEntryHeaders(w, e)
	w.Header().Set("Content-Length", strconv.Itoa(len(e.Value)))
	w.WriteHeader(http.StatusOK)
}

func setEntryHeaders(w http.ResponseWriter, e store.Entry) {
	w.Header().Set("ETag", `"`+strconv.FormatUint(e.Version, 10)+`"`)
	w.Header().Set("X-Version", strconv.FormatUint(e.Version, 10))
	if !e.ExpiresAt.IsZero() {
		w.Header().Set("X-Expires-At", e.ExpiresAt.UTC().Format(time.RFC3339))
	}
}

func (s *Server) putKey(w http.ResponseWriter, r *http.Request) {
	key := r.PathValue("key")
	if !s.permits(r, key) || reserved(key) {
		s.deny(w)
		return
	}
	if s.overQuota(r, key) {
		s.overQuotaDenied(w)
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, s.cfg.MaxValueBytes))
	if err != nil {
		var tooBig *http.MaxBytesError
		if errors.As(err, &tooBig) {
			s.metrics.Counter("too_large").Inc()
			fail(w, http.StatusRequestEntityTooLarge, "value larger than "+strconv.FormatInt(s.cfg.MaxValueBytes, 10)+" bytes")
			return
		}
		fail(w, http.StatusBadRequest, "could not read the body")
		return
	}
	ttl := s.cfg.DefaultTTL
	if text := r.URL.Query().Get("ttl"); text != "" {
		parsed, err := time.ParseDuration(text)
		if err != nil || parsed < 0 {
			fail(w, http.StatusBadRequest, "ttl is not a duration")
			return
		}
		ttl = parsed
	}
	var e store.Entry
	if match := r.Header.Get("If-Match"); match != "" {
		version, perr := strconv.ParseUint(trimQuotes(match), 10, 64)
		if perr != nil {
			fail(w, http.StatusBadRequest, "If-Match must be a version")
			return
		}
		e, err = s.store.CompareAndSet(key, body, ttl, version)
	} else {
		e, err = s.store.Set(key, body, ttl)
	}
	switch {
	case errors.Is(err, store.ErrConflict):
		fail(w, http.StatusPreconditionFailed, "version conflict")
	case errors.Is(err, store.ErrKeyEmpty):
		fail(w, http.StatusBadRequest, "empty key")
	case err != nil:
		fail(w, http.StatusInternalServerError, err.Error())
	default:
		s.metrics.Counter("writes").Inc()
		setEntryHeaders(w, e)
		w.WriteHeader(http.StatusNoContent)
	}
}

func trimQuotes(s string) string {
	if len(s) >= 2 && s[0] == '"' && s[len(s)-1] == '"' {
		return s[1 : len(s)-1]
	}
	return s
}

func (s *Server) deleteKey(w http.ResponseWriter, r *http.Request) {
	key := r.PathValue("key")
	if !s.permits(r, key) || reserved(key) {
		s.deny(w)
		return
	}
	err := s.store.Delete(key)
	if errors.Is(err, store.ErrNotFound) {
		fail(w, http.StatusNotFound, "no such key")
		return
	}
	if err != nil {
		fail(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.metrics.Counter("deletes").Inc()
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) scan(w http.ResponseWriter, r *http.Request) {
	limit := 100
	if text := r.URL.Query().Get("limit"); text != "" {
		n, err := strconv.Atoi(text)
		if err != nil || n < 1 || n > 1000 {
			fail(w, http.StatusBadRequest, "limit must be between 1 and 1000")
			return
		}
		limit = n
	}
	prefix := r.URL.Query().Get("prefix")
	if owner, confined := s.confinedTo(r); confined {
		home := owner + "/"
		if prefix == "" {
			prefix = home
		} else if !strings.HasPrefix(prefix, home) {
			s.deny(w)
			return
		}
	}
	keys := make([]string, 0, limit+1)
	for _, key := range s.store.Keys(prefix) {
		if !reserved(key) {
			keys = append(keys, key)
		}
	}
	truncated := len(keys) > limit
	if truncated {
		keys = keys[:limit]
	}
	writeJSON(w, http.StatusOK, map[string]any{"keys": keys, "truncated": truncated})
}
