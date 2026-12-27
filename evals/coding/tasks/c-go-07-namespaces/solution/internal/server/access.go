package server

import (
	"context"
	"net"
	"net/http"
	"strings"
)

// reservedPrefix starts the keys that hold API tokens: the API never serves them.
const reservedPrefix = "token:"

type ownerKey struct{}

// withOwner records the owner of the request's token.
func withOwner(r *http.Request, owner string) *http.Request {
	return r.WithContext(context.WithValue(r.Context(), ownerKey{}, owner))
}

// confinedTo returns the owner a request is confined to, and whether it is confined at all.
func (s *Server) confinedTo(r *http.Request) (string, bool) {
	if !s.cfg.Namespaces || s.auth == nil {
		return "", false
	}
	owner, ok := r.Context().Value(ownerKey{}).(string)
	if !ok || owner == "admin" {
		return "", false
	}
	return owner, true
}

// permits reports whether the owner of the request may use the key.
func (s *Server) permits(r *http.Request, key string) bool {
	owner, confined := s.confinedTo(r)
	return !confined || strings.HasPrefix(key, owner+"/")
}

func reserved(key string) bool { return strings.HasPrefix(key, reservedPrefix) }

// deny answers a refused request and counts it.
func (s *Server) deny(w http.ResponseWriter) {
	s.metrics.Counter("forbidden").Inc()
	fail(w, http.StatusForbidden, "forbidden")
}

// clientOf names the sender of a request that has no token: its host, whatever port it used.
func clientOf(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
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
