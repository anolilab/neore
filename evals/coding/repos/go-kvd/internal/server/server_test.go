package server

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"kvd.example/kvd/internal/auth"
	"kvd.example/kvd/internal/config"
	"kvd.example/kvd/internal/limiter"
	"kvd.example/kvd/internal/store"
)

func newServer(t *testing.T, mutate func(*Deps)) (*Server, *store.Store) {
	t.Helper()
	cfg := config.Default()
	cfg.MaxValueBytes = 16
	s := store.New()
	deps := Deps{Config: cfg, Store: s}
	if mutate != nil {
		mutate(&deps)
	}
	return New(deps), s
}

func do(h http.Handler, method, target, body string, headers ...string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, target, strings.NewReader(body))
	for i := 0; i+1 < len(headers); i += 2 {
		r.Header.Set(headers[i], headers[i+1])
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

func TestPutGetDelete(t *testing.T) {
	srv, _ := newServer(t, nil)
	if w := do(srv, "PUT", "/kv/a/b", "hello"); w.Code != http.StatusNoContent {
		t.Fatalf("PUT = %d", w.Code)
	}
	w := do(srv, "GET", "/kv/a/b", "")
	if w.Code != http.StatusOK || w.Body.String() != "hello" || w.Header().Get("X-Version") != "1" {
		t.Fatalf("GET = %d %q %v", w.Code, w.Body.String(), w.Header())
	}
	if w := do(srv, "DELETE", "/kv/a/b", ""); w.Code != http.StatusNoContent {
		t.Fatalf("DELETE = %d", w.Code)
	}
	if w := do(srv, "GET", "/kv/a/b", ""); w.Code != http.StatusNotFound {
		t.Fatalf("GET after DELETE = %d", w.Code)
	}
	if w := do(srv, "DELETE", "/kv/a/b", ""); w.Code != http.StatusNotFound {
		t.Fatalf("second DELETE = %d", w.Code)
	}
}

func TestHead(t *testing.T) {
	srv, _ := newServer(t, nil)
	do(srv, "PUT", "/kv/k", "12345")
	w := do(srv, "HEAD", "/kv/k", "")
	if w.Code != http.StatusOK || w.Header().Get("Content-Length") != "5" || w.Body.Len() != 0 {
		t.Fatalf("HEAD = %d %v %q", w.Code, w.Header(), w.Body.String())
	}
	if w := do(srv, "HEAD", "/kv/missing", ""); w.Code != http.StatusNotFound {
		t.Fatalf("HEAD of a missing key = %d", w.Code)
	}
}

func TestValueTooLarge(t *testing.T) {
	srv, _ := newServer(t, nil)
	if w := do(srv, "PUT", "/kv/k", strings.Repeat("x", 17)); w.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("PUT of 17 bytes with a limit of 16 = %d", w.Code)
	}
	if w := do(srv, "PUT", "/kv/k", strings.Repeat("x", 16)); w.Code != http.StatusNoContent {
		t.Fatalf("PUT of 16 bytes = %d", w.Code)
	}
}

func TestTTLQuery(t *testing.T) {
	srv, s := newServer(t, nil)
	if w := do(srv, "PUT", "/kv/k?ttl=1h", "v"); w.Code != http.StatusNoContent {
		t.Fatalf("PUT = %d", w.Code)
	}
	e, _ := s.Get("k")
	if e.ExpiresAt.IsZero() || time.Until(e.ExpiresAt) > time.Hour {
		t.Fatalf("expiry = %v", e.ExpiresAt)
	}
	if w := do(srv, "PUT", "/kv/k?ttl=soon", "v"); w.Code != http.StatusBadRequest {
		t.Fatalf("bad ttl = %d", w.Code)
	}
}

func TestIfMatch(t *testing.T) {
	srv, _ := newServer(t, nil)
	w := do(srv, "PUT", "/kv/k", "a")
	version := w.Header().Get("X-Version")
	if w := do(srv, "PUT", "/kv/k", "b", "If-Match", `"`+version+`"`); w.Code != http.StatusNoContent {
		t.Fatalf("matching If-Match = %d", w.Code)
	}
	if w := do(srv, "PUT", "/kv/k", "c", "If-Match", `"`+version+`"`); w.Code != http.StatusPreconditionFailed {
		t.Fatalf("stale If-Match = %d", w.Code)
	}
	if w := do(srv, "PUT", "/kv/k", "c", "If-Match", "abc"); w.Code != http.StatusBadRequest {
		t.Fatalf("garbled If-Match = %d", w.Code)
	}
}

func TestScan(t *testing.T) {
	srv, s := newServer(t, nil)
	for _, k := range []string{"x/1", "x/2", "x/3", "y/1"} {
		s.Set(k, nil, 0)
	}
	var body struct {
		Keys      []string `json:"keys"`
		Truncated bool     `json:"truncated"`
	}
	w := do(srv, "GET", "/scan?prefix=x/&limit=2", "")
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if len(body.Keys) != 2 || !body.Truncated || body.Keys[0] != "x/1" {
		t.Fatalf("scan = %+v", body)
	}
	if w := do(srv, "GET", "/scan?limit=0", ""); w.Code != http.StatusBadRequest {
		t.Fatalf("limit=0 = %d", w.Code)
	}
}

func TestBatch(t *testing.T) {
	srv, _ := newServer(t, nil)
	w := do(srv, "POST", "/batch", `[{"op":"set","key":"a","value":"1"},{"op":"get","key":"a"},{"op":"get","key":"zz"},{"op":"delete","key":"a"},{"op":"nope","key":"a"}]`)
	var results []Result
	if err := json.Unmarshal(w.Body.Bytes(), &results); err != nil {
		t.Fatal(err)
	}
	want := []int{204, 200, 404, 204, 400}
	for i, status := range want {
		if results[i].Status != status {
			t.Errorf("result %d status = %d, want %d", i, results[i].Status, status)
		}
	}
	if results[1].Value != "1" {
		t.Errorf("get value = %q", results[1].Value)
	}
	if w := do(srv, "POST", "/batch", `[]`); w.Code != http.StatusBadRequest {
		t.Fatalf("empty batch = %d", w.Code)
	}
}

func TestAuth(t *testing.T) {
	tokens := store.New()
	a := auth.New(tokens)
	a.Issue("secret", "ada", 0)
	srv, _ := newServer(t, func(d *Deps) { d.Auth = a })
	if w := do(srv, "GET", "/kv/k", ""); w.Code != http.StatusUnauthorized {
		t.Fatalf("no token = %d", w.Code)
	}
	if w := do(srv, "GET", "/kv/k", "", "Authorization", "Bearer wrong"); w.Code != http.StatusUnauthorized {
		t.Fatalf("wrong token = %d", w.Code)
	}
	if w := do(srv, "GET", "/kv/k", "", "Authorization", "Bearer secret"); w.Code != http.StatusNotFound {
		t.Fatalf("right token = %d", w.Code)
	}
	if w := do(srv, "GET", "/healthz", ""); w.Code != http.StatusOK {
		t.Fatalf("healthz needs no token, got %d", w.Code)
	}
}

func TestRateLimit(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	lim := limiter.New(1, 2, func() time.Time { return now })
	srv, _ := newServer(t, func(d *Deps) { d.Limiter = lim })
	for i := 0; i < 2; i++ {
		if w := do(srv, "GET", "/kv/k", ""); w.Code != http.StatusNotFound {
			t.Fatalf("request %d = %d", i+1, w.Code)
		}
	}
	w := do(srv, "GET", "/kv/k", "")
	if w.Code != http.StatusTooManyRequests || w.Header().Get("Retry-After") != "1" {
		t.Fatalf("third request = %d %v", w.Code, w.Header())
	}
}

func TestMetricsText(t *testing.T) {
	srv, _ := newServer(t, nil)
	do(srv, "PUT", "/kv/k", "v")
	do(srv, "GET", "/kv/k", "")
	do(srv, "GET", "/kv/none", "")
	w := do(srv, "GET", "/metrics", "")
	body, _ := io.ReadAll(w.Body)
	for _, want := range []string{"hits 1\n", "misses 1\n", "writes 1\n"} {
		if !strings.Contains(string(body), want) {
			t.Errorf("metrics lack %q:\n%s", want, body)
		}
	}
}
