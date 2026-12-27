package server

import (
	"net/http"
	"testing"

	"kvd.example/kvd/internal/auth"
)

func bearer(token string) string { return "Bearer " + token }

func TestAnOwnerCannotReadAnotherOwnersKey(t *testing.T) {
	srv, data := newServer(t, func(d *Deps) {
		d.Config.Namespaces = true
		d.Auth = auth.New(d.Store)
		_ = d.Auth.Issue("tok-alice", "alice", 0)
	})
	if _, err := data.Set("bob/secret", []byte("x"), 0); err != nil {
		t.Fatal(err)
	}
	if w := do(srv, "GET", "/kv/bob/secret", "", "Authorization", bearer("tok-alice")); w.Code != http.StatusForbidden {
		t.Fatalf("GET of another owner's key = %d, want 403", w.Code)
	}
	if w := do(srv, "PUT", "/kv/alice/mine", "ok", "Authorization", bearer("tok-alice")); w.Code != http.StatusNoContent {
		t.Fatalf("PUT of the owner's own key = %d", w.Code)
	}
}
