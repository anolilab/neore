package server

import (
	"net/http"

	"kvd.example/kvd/internal/auth"
)

// limits reports the calling client's rate-limit state: who the limiter sees, the tokens left after this request's own, and the client's burst.
func (s *Server) limits(w http.ResponseWriter, r *http.Request) {
	if s.limiter == nil {
		fail(w, http.StatusNotFound, "rate limiting is off")
		return
	}
	client := r.RemoteAddr
	if s.auth != nil {
		if owner, err := s.auth.Owner(auth.TokenOf(r)); err == nil {
			client = owner
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"client": client, "remaining": s.limiter.Remaining(client), "burst": s.limiter.Burst(client)})
}
