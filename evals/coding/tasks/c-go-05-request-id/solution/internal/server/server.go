// Package server is kvd's HTTP API.
//
//	GET    /kv/{key}      the value (404 when absent), with ETag and X-Version headers
//	HEAD   /kv/{key}      the same headers without a body
//	PUT    /kv/{key}      store the body; ?ttl=30s sets an expiry; If-Match makes it a compare-and-set
//	DELETE /kv/{key}      remove the key
//	GET    /scan          keys with ?prefix=, at most ?limit=
//	POST   /batch         several operations in one request
//	GET    /healthz       liveness
//	GET    /metrics       counters as text
package server

import (
	"log/slog"
	"net/http"
	"time"

	"kvd.example/kvd/internal/auth"
	"kvd.example/kvd/internal/config"
	"kvd.example/kvd/internal/limiter"
	"kvd.example/kvd/internal/metrics"
	"kvd.example/kvd/internal/store"
)

// Server serves a store over HTTP.
type Server struct {
	cfg     config.Config
	store   *store.Store
	auth    *auth.Authenticator
	limiter *limiter.Limiter
	metrics *metrics.Registry
	log     *slog.Logger
	started time.Time
	mux     *http.ServeMux
}

// Deps are what a server needs from the rest of the process.
type Deps struct {
	Config  config.Config
	Store   *store.Store
	Auth    *auth.Authenticator // nil disables authentication
	Limiter *limiter.Limiter    // nil disables rate limiting
	Metrics *metrics.Registry
	Logger  *slog.Logger
}

// New builds a server and its routes.
func New(d Deps) *Server {
	s := &Server{cfg: d.Config, store: d.Store, auth: d.Auth, limiter: d.Limiter, metrics: d.Metrics, log: d.Logger, started: time.Now(), mux: http.NewServeMux()}
	if s.metrics == nil {
		s.metrics = metrics.NewRegistry()
	}
	if s.log == nil {
		s.log = slog.New(slog.DiscardHandler)
	}
	s.routes()
	return s
}

func (s *Server) routes() {
	s.mux.HandleFunc("GET /healthz", s.health)
	s.mux.HandleFunc("GET /metrics", s.guard(s.metricsText))
	s.mux.HandleFunc("GET /kv/{key...}", s.guard(s.getKey))
	s.mux.HandleFunc("HEAD /kv/{key...}", s.guard(s.headKey))
	s.mux.HandleFunc("PUT /kv/{key...}", s.guard(s.putKey))
	s.mux.HandleFunc("DELETE /kv/{key...}", s.guard(s.deleteKey))
	s.mux.HandleFunc("GET /scan", s.guard(s.scan))
	s.mux.HandleFunc("POST /batch", s.guard(s.batch))
}

// ServeHTTP makes a Server an http.Handler. Every request, whatever route it reaches (or none), gets an id before anything else runs and one log line when it is done.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	id := requestID(r)
	w.Header().Set(requestIDHeader, id)
	rec := &statusRecorder{ResponseWriter: w}
	s.mux.ServeHTTP(rec, r)
	s.log.Info("request", "method", r.Method, "path", r.URL.Path, "status", rec.code(), "request_id", id)
}

func (s *Server) health(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "uptime_seconds": int(time.Since(s.started).Seconds()), "keys": s.store.Len()})
}

func (s *Server) metricsText(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	_ = s.metrics.WriteText(w)
}
