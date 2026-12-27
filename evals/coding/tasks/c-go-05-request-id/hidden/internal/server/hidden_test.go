package server

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"kvd.example/kvd/internal/auth"
	"kvd.example/kvd/internal/limiter"
	"kvd.example/kvd/internal/store"
)

// hiddenCapture keeps every record with the attributes of the logger's With calls, so that a line written through `log.With(...)` counts as much as one written with all its attributes at once.
type hiddenCapture struct {
	records *[]slog.Record
	attrs   []slog.Attr
}

func (c hiddenCapture) Enabled(context.Context, slog.Level) bool { return true }
func (c hiddenCapture) Handle(_ context.Context, r slog.Record) error {
	r = r.Clone()
	r.AddAttrs(c.attrs...)
	*c.records = append(*c.records, r)
	return nil
}
func (c hiddenCapture) WithAttrs(attrs []slog.Attr) slog.Handler {
	return hiddenCapture{records: c.records, attrs: append(append([]slog.Attr(nil), c.attrs...), attrs...)}
}
func (c hiddenCapture) WithGroup(string) slog.Handler { return c }

func hiddenAttrs(r slog.Record) map[string]any {
	out := map[string]any{}
	r.Attrs(func(a slog.Attr) bool {
		out[a.Key] = a.Value.Any()
		return true
	})
	return out
}

func hiddenIDOf(t *testing.T, w *httptest.ResponseRecorder) string {
	t.Helper()
	id := w.Header().Get("X-Request-Id")
	if !generatedID.MatchString(id) {
		t.Fatalf("X-Request-Id = %q, want a generated id of 16 lower-case hex digits", id)
	}
	return id
}

func TestHiddenEveryRouteCarriesAnID(t *testing.T) {
	srv, s := newServer(t, nil)
	s.Set("a", []byte("v"), 0)
	for _, c := range []struct{ method, target, body string }{
		{"GET", "/healthz", ""},
		{"GET", "/metrics", ""},
		{"GET", "/kv/a", ""},
		{"HEAD", "/kv/a", ""},
		{"HEAD", "/kv/zz", ""},
		{"PUT", "/kv/b", "x"},
		{"DELETE", "/kv/b", ""},
		{"GET", "/scan?prefix=a", ""},
		{"GET", "/scan?limit=0", ""},
		{"POST", "/batch", `[{"op":"get","key":"a"}]`},
		{"POST", "/batch", `not json`},
		{"GET", "/no/such/route", ""},
		{"POST", "/healthz", ""},
		{"PUT", "/scan", ""},
	} {
		w := do(srv, c.method, c.target, c.body)
		if !generatedID.MatchString(w.Header().Get("X-Request-Id")) {
			t.Errorf("%s %s (%d): X-Request-Id = %q", c.method, c.target, w.Code, w.Header().Get("X-Request-Id"))
		}
	}
}

func TestHiddenRefusedRequestsCarryTheID(t *testing.T) {
	tokens := store.New()
	a := auth.New(tokens)
	if err := a.Issue("good", "alice", 0); err != nil {
		t.Fatal(err)
	}
	clock := func() time.Time { return time.Unix(1_000, 0) }
	srv, _ := newServer(t, func(d *Deps) {
		d.Auth = a
		d.Limiter = limiter.New(1, 1, clock)
	})
	w := do(srv, "GET", "/kv/a", "", "X-Request-Id", "from-the-client")
	if w.Code != http.StatusUnauthorized || w.Header().Get("X-Request-Id") != "from-the-client" {
		t.Fatalf("a request without a token: %d, id %q", w.Code, w.Header().Get("X-Request-Id"))
	}
	var body map[string]string
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil || body["request_id"] != "from-the-client" || body["error"] == "" {
		t.Fatalf("the 401 body is %q (%v)", w.Body.String(), err)
	}
	w = do(srv, "GET", "/kv/a", "")
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("status %d", w.Code)
	}
	id := hiddenIDOf(t, w)
	if !strings.Contains(w.Body.String(), `"request_id":"`+id+`"`) {
		t.Fatalf("the 401 body %q does not carry %s", w.Body.String(), id)
	}
	do(srv, "GET", "/kv/a", "", "Authorization", "Bearer good")
	w = do(srv, "GET", "/kv/a", "", "Authorization", "Bearer good")
	if w.Code != http.StatusTooManyRequests {
		t.Fatalf("second request in the same instant = %d, want 429", w.Code)
	}
	id = hiddenIDOf(t, w)
	if !strings.Contains(w.Body.String(), `"request_id":"`+id+`"`) || w.Header().Get("Retry-After") != "1" {
		t.Fatalf("the 429 answer: %q, Retry-After %q", w.Body.String(), w.Header().Get("Retry-After"))
	}
}

func TestHiddenClientIDsAreKeptOrReplaced(t *testing.T) {
	srv, _ := newServer(t, nil)
	longest := strings.Repeat("a", 64)
	for _, id := range []string{"x", longest, "A-Z.a_z-0", "550e8400-e29b-41d4-a716-446655440000"} {
		if got := do(srv, "GET", "/healthz", "", "X-Request-Id", id).Header().Get("X-Request-Id"); got != id {
			t.Errorf("a valid id %q came back as %q", id, got)
		}
	}
	for _, id := range []string{"", strings.Repeat("a", 65), "has space", "semi;colon", "slash/id", "ünï", "tab\tid", "a,b"} {
		got := do(srv, "GET", "/healthz", "", "X-Request-Id", id).Header().Get("X-Request-Id")
		if got == id || !generatedID.MatchString(got) {
			t.Errorf("an invalid id %q came back as %q, want a generated id", id, got)
		}
	}
	// two header lines are not one id
	r := httptest.NewRequest("GET", "/healthz", nil)
	r.Header.Add("X-Request-Id", "first")
	r.Header.Add("X-Request-Id", "second")
	w := httptest.NewRecorder()
	srv.ServeHTTP(w, r)
	if got := w.Header().Get("X-Request-Id"); got == "first" || got == "second" || !generatedID.MatchString(got) {
		t.Errorf("two X-Request-Id lines gave %q, want a generated id", got)
	}
	if values := w.Header().Values("X-Request-Id"); len(values) != 1 {
		t.Errorf("the response has %d X-Request-Id lines, want 1", len(values))
	}
}

func TestHiddenIDsAreDifferentForEveryRequest(t *testing.T) {
	srv, _ := newServer(t, nil)
	seen := map[string]bool{}
	for i := 0; i < 300; i++ {
		id := hiddenIDOf(t, do(srv, "GET", "/healthz", ""))
		if seen[id] {
			t.Fatalf("the id %s was handed out twice", id)
		}
		seen[id] = true
	}
}

func TestHiddenErrorBodiesCarryTheIDAndNothingElseChanges(t *testing.T) {
	srv, s := newServer(t, nil)
	e, _ := s.Set("k", []byte("v"), 0)
	for _, c := range []struct {
		method, target, body string
		headers              []string
		status               int
	}{
		{"GET", "/kv/missing", "", nil, 404},
		{"DELETE", "/kv/missing", "", nil, 404},
		{"PUT", "/kv/k?ttl=soon", "x", nil, 400},
		{"PUT", "/kv/k", strings.Repeat("z", 17), nil, 413},
		{"PUT", "/kv/k", "x", []string{"If-Match", `"` + "999" + `"`}, 412},
		{"GET", "/scan?limit=5000", "", nil, 400},
		{"POST", "/batch", "oops", nil, 400},
	} {
		w := do(srv, c.method, c.target, c.body, c.headers...)
		if w.Code != c.status {
			t.Errorf("%s %s = %d, want %d", c.method, c.target, w.Code, c.status)
			continue
		}
		id := hiddenIDOf(t, w)
		var body map[string]any
		if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
			t.Errorf("%s %s: body %q is not JSON", c.method, c.target, w.Body.String())
			continue
		}
		if body["request_id"] != id || body["error"] == nil || len(body) != 2 {
			t.Errorf("%s %s: body %v, want exactly error and request_id=%s", c.method, c.target, body, id)
		}
	}
	// bodies that are not error bodies stay as they were
	w := do(srv, "GET", "/kv/k", "")
	if w.Body.String() != "v" || w.Header().Get("X-Version") != "1" || w.Header().Get("ETag") != `"`+"1"+`"` || e.Version != 1 {
		t.Errorf("a successful GET changed: %q %v", w.Body.String(), w.Header())
	}
	var health map[string]any
	if err := json.Unmarshal(do(srv, "GET", "/healthz", "").Body.Bytes(), &health); err != nil {
		t.Fatal(err)
	}
	if _, has := health["request_id"]; has {
		t.Errorf("the /healthz body carries a request_id: %v", health)
	}
	var results []map[string]any
	w = do(srv, "POST", "/batch", `[{"op":"get","key":"k"},{"op":"get","key":"nope"}]`)
	if err := json.Unmarshal(w.Body.Bytes(), &results); err != nil || len(results) != 2 {
		t.Fatalf("batch body %q (%v)", w.Body.String(), err)
	}
	for _, r := range results {
		if _, has := r["request_id"]; has {
			t.Errorf("a batch result carries a request_id: %v", r)
		}
	}
}

func TestHiddenOneLogLineForEveryRequest(t *testing.T) {
	var records []slog.Record
	srv, _ := newServer(t, func(d *Deps) { d.Logger = slog.New(hiddenCapture{records: &records}) })
	type want struct {
		method, target, body string
		status               int
	}
	cases := []want{
		{"GET", "/healthz", "", 200},
		{"PUT", "/kv/a", "x", 204},
		{"GET", "/kv/a", "", 200},
		{"GET", "/kv/missing", "", 404},
		{"GET", "/metrics", "", 200}, // the handler writes a body and never chooses a status
		{"GET", "/no/such/route", "", 404},
		{"POST", "/healthz", "", 405},
		{"POST", "/batch", `[{"op":"delete","key":"a"}]`, 200},
	}
	ids := []string{}
	for _, c := range cases {
		w := do(srv, c.method, c.target, c.body)
		if w.Code != c.status {
			t.Fatalf("%s %s = %d, want %d", c.method, c.target, w.Code, c.status)
		}
		ids = append(ids, hiddenIDOf(t, w))
	}
	var lines []slog.Record
	for _, r := range records {
		if r.Message == "request" {
			lines = append(lines, r)
		}
	}
	if len(lines) != len(cases) {
		t.Fatalf("%d request log lines for %d requests", len(lines), len(cases))
	}
	for i, c := range cases {
		line := lines[i]
		attrs := hiddenAttrs(line)
		path, _, _ := strings.Cut(c.target, "?")
		if line.Level != slog.LevelInfo || attrs["method"] != c.method || attrs["path"] != path || attrs["request_id"] != ids[i] {
			t.Errorf("log line %d is %v %v, want %s %s %s", i, line.Level, attrs, c.method, path, ids[i])
		}
		if status, ok := attrs["status"].(int64); !ok || int(status) != c.status {
			if n, isInt := attrs["status"].(int); !isInt || n != c.status {
				t.Errorf("log line %d: status %v (%T), want %d", i, attrs["status"], attrs["status"], c.status)
			}
		}
	}
}

func TestHiddenALineIsWrittenAfterTheAnswer(t *testing.T) {
	var buf bytes.Buffer
	srv, _ := newServer(t, func(d *Deps) { d.Logger = slog.New(slog.NewTextHandler(&buf, nil)) })
	w := do(srv, "GET", "/healthz", "", "X-Request-Id", "trace-1")
	if w.Code != 200 || !strings.Contains(buf.String(), "msg=request") || !strings.Contains(buf.String(), "request_id=trace-1") || strings.Count(buf.String(), "\n") != 1 {
		t.Fatalf("log output %q", buf.String())
	}
}
