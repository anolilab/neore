package server

import (
	"net/http"
	"regexp"
	"strings"
	"testing"
)

var generatedID = regexp.MustCompile(`^[0-9a-f]{16}$`)

func TestRequestIDEchoedWhenValid(t *testing.T) {
	srv, _ := newServer(t, nil)
	w := do(srv, "PUT", "/kv/a", "x", "X-Request-Id", "client-7.retry_2")
	if got := w.Header().Get("X-Request-Id"); got != "client-7.retry_2" {
		t.Fatalf("X-Request-Id = %q, want the id the client sent", got)
	}
}

func TestRequestIDGeneratedWhenMissing(t *testing.T) {
	srv, _ := newServer(t, nil)
	first := do(srv, "GET", "/kv/missing", "").Header().Get("X-Request-Id")
	second := do(srv, "GET", "/kv/missing", "").Header().Get("X-Request-Id")
	if !generatedID.MatchString(first) || !generatedID.MatchString(second) {
		t.Fatalf("generated ids %q and %q are not 16 lower-case hex digits", first, second)
	}
	if first == second {
		t.Fatalf("two requests got the same id %q", first)
	}
}

func TestRequestIDInErrorBody(t *testing.T) {
	srv, _ := newServer(t, nil)
	w := do(srv, "GET", "/kv/missing", "", "X-Request-Id", "abc123")
	if w.Code != http.StatusNotFound {
		t.Fatalf("GET = %d", w.Code)
	}
	if want := `"request_id":"abc123"`; !strings.Contains(w.Body.String(), want) {
		t.Fatalf("body %q does not carry %s", w.Body.String(), want)
	}
}
