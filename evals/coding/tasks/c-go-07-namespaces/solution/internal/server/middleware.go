package server

import (
	"encoding/json"
	"errors"
	"net/http"
	"strconv"

	"kvd.example/kvd/internal/auth"
)

type apiError struct {
	Error string `json:"error"`
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

func fail(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, apiError{Error: message})
}

// guard wraps a handler with authentication, rate limiting and request counting.
func (s *Server) guard(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		s.metrics.Counter("requests").Inc()
		client := clientOf(r)
		if s.auth != nil {
			token := auth.TokenOf(r)
			owner, err := s.auth.Owner(token)
			if err != nil {
				s.metrics.Counter("unauthorized").Inc()
				status := http.StatusUnauthorized
				if !errors.Is(err, auth.ErrUnauthorized) {
					status = http.StatusInternalServerError
				}
				fail(w, status, "unauthorized")
				return
			}
			client = owner
			r = withOwner(r, owner)
			w.Header().Set("X-Owner", owner)
		}
		if s.limiter != nil && !s.limiter.Allow(client) {
			s.metrics.Counter("rate_limited").Inc()
			w.Header().Set("Retry-After", "1")
			fail(w, http.StatusTooManyRequests, "rate limit exceeded")
			return
		}
		w.Header().Set("X-RateLimit-Remaining", strconv.Itoa(s.remaining(client)))
		next(w, r)
	}
}

func (s *Server) remaining(client string) int {
	if s.limiter == nil {
		return -1
	}
	return s.limiter.Remaining(client)
}
