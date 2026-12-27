package server

import (
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"kvd.example/kvd/internal/store"
)

// Operation is one step of a batch request.
type Operation struct {
	Op    string `json:"op"` // get, set or delete
	Key   string `json:"key"`
	Value string `json:"value,omitempty"`
	TTL   string `json:"ttl,omitempty"`
}

// Result is the outcome of one operation: a status code in HTTP's vocabulary, and the value of a successful get.
type Result struct {
	Status int    `json:"status"`
	Value  string `json:"value,omitempty"`
	Error  string `json:"error,omitempty"`
}

const maxBatch = 100

func (s *Server) batch(w http.ResponseWriter, r *http.Request) {
	var ops []Operation
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<20)).Decode(&ops); err != nil {
		fail(w, http.StatusBadRequest, "the body must be a JSON array of operations")
		return
	}
	if len(ops) == 0 || len(ops) > maxBatch {
		fail(w, http.StatusBadRequest, "a batch holds between 1 and 100 operations")
		return
	}
	results := make([]Result, len(ops))
	for i, op := range ops {
		results[i] = s.apply(r, op)
	}
	s.metrics.Counter("batches").Inc()
	writeJSON(w, http.StatusOK, results)
}

func (s *Server) refused(r *http.Request, op Operation) (Result, bool) {
	if !s.permits(r, op.Key) || (op.Op != "get" && reserved(op.Key)) {
		s.metrics.Counter("forbidden").Inc()
		return Result{Status: http.StatusForbidden, Error: "forbidden"}, true
	}
	return Result{}, false
}

func (s *Server) apply(r *http.Request, op Operation) Result {
	switch op.Op {
	case "get", "set", "delete":
		if result, refused := s.refused(r, op); refused {
			return result
		}
	}
	switch op.Op {
	case "get":
		if reserved(op.Key) {
			return Result{Status: http.StatusNotFound, Error: "no such key"}
		}
		e, err := s.lookup(op.Key)
		if errors.Is(err, store.ErrNotFound) {
			return Result{Status: http.StatusNotFound, Error: "no such key"}
		}
		if err != nil {
			return Result{Status: http.StatusInternalServerError, Error: err.Error()}
		}
		return Result{Status: http.StatusOK, Value: string(e.Value)}
	case "set":
		if s.overQuota(r, op.Key) {
			s.metrics.Counter("quota_exceeded").Inc()
			return Result{Status: http.StatusConflict, Error: "quota exceeded"}
		}
		if int64(len(op.Value)) > s.cfg.MaxValueBytes {
			return Result{Status: http.StatusRequestEntityTooLarge, Error: "value too large"}
		}
		ttl := s.cfg.DefaultTTL
		if op.TTL != "" {
			parsed, err := time.ParseDuration(op.TTL)
			if err != nil || parsed < 0 {
				return Result{Status: http.StatusBadRequest, Error: "ttl is not a duration"}
			}
			ttl = parsed
		}
		if _, err := s.store.Set(op.Key, []byte(op.Value), ttl); err != nil {
			return Result{Status: http.StatusBadRequest, Error: err.Error()}
		}
		return Result{Status: http.StatusNoContent}
	case "delete":
		if err := s.store.Delete(op.Key); err != nil {
			return Result{Status: http.StatusNotFound, Error: "no such key"}
		}
		return Result{Status: http.StatusNoContent}
	}
	return Result{Status: http.StatusBadRequest, Error: "unknown op " + op.Op}
}
