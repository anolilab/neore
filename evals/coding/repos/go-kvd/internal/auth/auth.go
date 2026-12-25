// Package auth checks API tokens. Tokens live in the store itself under the "token:" prefix, so they can be added and revoked at run time.
package auth

import (
	"errors"
	"net/http"
	"strings"
	"time"

	"kvd.example/kvd/internal/store"
)

const prefix = "token:"

// ErrUnauthorized is returned for a missing, unknown or expired token.
var ErrUnauthorized = errors.New("auth: unauthorized")

// Authenticator validates bearer tokens against a store.
type Authenticator struct {
	tokens *store.Store
}

// New returns an authenticator reading tokens from s.
func New(s *store.Store) *Authenticator { return &Authenticator{tokens: s} }

// Issue records token for the named owner and returns it. A ttl of zero means it never expires.
func (a *Authenticator) Issue(token, owner string, ttl time.Duration) error {
	_, err := a.tokens.Set(prefix+token, []byte(owner), ttl)
	return err
}

// Revoke removes a token; revoking an unknown token is not an error.
func (a *Authenticator) Revoke(token string) error {
	err := a.tokens.Delete(prefix + token)
	if errors.Is(err, store.ErrNotFound) {
		return nil
	}
	return err
}

// Owner returns the owner a live token belongs to.
func (a *Authenticator) Owner(token string) (string, error) {
	e, err := a.tokens.Get(prefix + token)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return "", ErrUnauthorized
		}
		return "", err
	}
	return string(e.Value), nil
}

// TokenOf extracts the bearer token of a request.
func TokenOf(r *http.Request) string {
	header := r.Header.Get("Authorization")
	if scheme, token, ok := strings.Cut(header, " "); ok && strings.EqualFold(scheme, "Bearer") {
		return strings.TrimSpace(token)
	}
	return ""
}
