package server

import (
	"context"
	"net"
	"net/http"
	"strings"
)

const reservedPrefix = "token:"

type ownerKey struct{}

func withOwner(r *http.Request, owner string) *http.Request {
	return r.WithContext(context.WithValue(r.Context(), ownerKey{}, owner))
}

func (s *Server) confinedTo(r *http.Request) (string, bool) {
	if s.auth == nil || !s.cfg.Namespaces {
		return "", false
	}
	if owner, ok := r.Context().Value(ownerKey{}).(string); ok && owner != "admin" {
		return owner, true
	}
	return "", false
}

func (s *Server) permits(r *http.Request, key string) bool {
	owner, confined := s.confinedTo(r)
	if !confined {
		return true
	}
	rest, found := strings.CutPrefix(key, owner)
	return found && strings.HasPrefix(rest, "/")
}

func reserved(key string) bool {
	_, found := strings.CutPrefix(key, reservedPrefix)
	return found
}

func (s *Server) deny(w http.ResponseWriter) {
	s.metrics.Counter("forbidden").Add(1)
	fail(w, http.StatusForbidden, "forbidden")
}

func clientOf(r *http.Request) string {
	if host, _, err := net.SplitHostPort(r.RemoteAddr); err == nil {
		return host
	}
	return r.RemoteAddr
}

// ownerName is the owner of the request's token, when it has one.
func ownerName(r *http.Request) (string, bool) {
	owner, ok := r.Context().Value(ownerKey{}).(string)
	return owner, ok
}

// overQuota reports whether writing key would create it for a confined owner who has no room left.
func (s *Server) overQuota(r *http.Request, key string) bool {
	owner, confined := s.confinedTo(r)
	if !confined || s.cfg.MaxKeysPerOwner <= 0 {
		return false
	}
	if _, err := s.store.Get(key); err == nil {
		return false
	}
	return len(s.store.Keys(owner+"/")) >= s.cfg.MaxKeysPerOwner
}

func (s *Server) overQuotaDenied(w http.ResponseWriter) {
	s.metrics.Counter("quota_exceeded").Inc()
	fail(w, http.StatusConflict, "quota exceeded")
}

func (s *Server) whoami(w http.ResponseWriter, r *http.Request) {
	owner, ok := ownerName(r)
	if s.auth == nil || !ok {
		fail(w, http.StatusNotFound, "no such route")
		return
	}
	namespace := ""
	if _, confined := s.confinedTo(r); confined {
		namespace = owner + "/"
	}
	writeJSON(w, http.StatusOK, map[string]string{"owner": owner, "namespace": namespace})
}
