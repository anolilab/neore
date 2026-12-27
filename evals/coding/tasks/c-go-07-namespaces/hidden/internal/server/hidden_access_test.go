package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"kvd.example/kvd/internal/auth"
	"kvd.example/kvd/internal/config"
	"kvd.example/kvd/internal/limiter"
	"kvd.example/kvd/internal/store"
)

func hiddenAccess(t *testing.T, namespaces bool, mutate func(*Deps)) (*Server, *store.Store) {
	t.Helper()
	cfg := config.Default()
	cfg.MaxValueBytes = 64
	cfg.Namespaces = namespaces
	data := store.New()
	a := auth.New(data)
	for token, owner := range map[string]string{"tok-alice": "alice", "tok-bob": "bob", "tok-admin": "admin"} {
		if err := a.Issue(token, owner, 0); err != nil {
			t.Fatal(err)
		}
	}
	deps := Deps{Config: cfg, Store: data, Auth: a}
	if mutate != nil {
		mutate(&deps)
	}
	return New(deps), data
}

func hiddenCall(h http.Handler, token, method, target, body string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, target, strings.NewReader(body))
	if token != "" {
		r.Header.Set("Authorization", "Bearer "+token)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

func hiddenForbidden(t *testing.T, w *httptest.ResponseRecorder, what string) {
	t.Helper()
	if w.Code != http.StatusForbidden {
		t.Fatalf("%s = %d %q, want 403", what, w.Code, w.Body.String())
	}
	if strings.TrimSpace(w.Body.String()) != `{"error":"forbidden"}` && w.Body.Len() != 0 {
		t.Fatalf("%s body = %q, want {\"error\":\"forbidden\"}", what, w.Body.String())
	}
}

func hiddenScan(t *testing.T, h http.Handler, token, query string) (int, []string, bool) {
	t.Helper()
	w := hiddenCall(h, token, "GET", "/scan"+query, "")
	if w.Code != http.StatusOK {
		return w.Code, nil, false
	}
	var out struct {
		Keys      []string `json:"keys"`
		Truncated bool     `json:"truncated"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	return w.Code, out.Keys, out.Truncated
}

func TestHiddenAnOwnerUsesItsOwnNamespace(t *testing.T) {
	srv, _ := hiddenAccess(t, true, nil)
	if w := hiddenCall(srv, "tok-alice", "PUT", "/kv/alice/a/b", "v"); w.Code != http.StatusNoContent {
		t.Fatalf("PUT = %d", w.Code)
	}
	for _, method := range []string{"GET", "HEAD"} {
		if w := hiddenCall(srv, "tok-alice", method, "/kv/alice/a/b", ""); w.Code != http.StatusOK {
			t.Fatalf("%s = %d", method, w.Code)
		}
	}
	if w := hiddenCall(srv, "tok-alice", "DELETE", "/kv/alice/a/b", ""); w.Code != http.StatusNoContent {
		t.Fatalf("DELETE = %d", w.Code)
	}
}

func TestHiddenAnotherNamespaceIsForbiddenForEveryMethodAndWhetherOrNotItExists(t *testing.T) {
	srv, data := hiddenAccess(t, true, nil)
	_, _ = data.Set("bob/exists", []byte("x"), 0)
	for _, key := range []string{"bob/exists", "bob/missing", "carol/x", "other"} {
		hiddenForbidden(t, hiddenCall(srv, "tok-alice", "GET", "/kv/"+key, ""), "GET "+key)
		if w := hiddenCall(srv, "tok-alice", "HEAD", "/kv/"+key, ""); w.Code != http.StatusForbidden {
			t.Fatalf("HEAD %s = %d", key, w.Code)
		}
		hiddenForbidden(t, hiddenCall(srv, "tok-alice", "PUT", "/kv/"+key, "v"), "PUT "+key)
		hiddenForbidden(t, hiddenCall(srv, "tok-alice", "DELETE", "/kv/"+key, ""), "DELETE "+key)
	}
	if e, err := data.Get("bob/exists"); err != nil || string(e.Value) != "x" {
		t.Fatalf("bob/exists changed: %v %v", e, err)
	}
	if _, err := data.Get("other"); err == nil {
		t.Fatal("a refused PUT stored the key")
	}
}

func TestHiddenTheOwnersNameNeedsTheSlash(t *testing.T) {
	srv, _ := hiddenAccess(t, true, nil)
	for _, key := range []string{"alicex/k", "alice", "alic/k", "Alice/k"} {
		hiddenForbidden(t, hiddenCall(srv, "tok-alice", "GET", "/kv/"+key, ""), "GET "+key)
	}
}

func TestHiddenAdminMayUseEveryKey(t *testing.T) {
	srv, _ := hiddenAccess(t, true, nil)
	if w := hiddenCall(srv, "tok-admin", "PUT", "/kv/bob/x", "v"); w.Code != http.StatusNoContent {
		t.Fatalf("PUT = %d", w.Code)
	}
	if w := hiddenCall(srv, "tok-admin", "GET", "/kv/bob/x", ""); w.Code != http.StatusOK {
		t.Fatalf("GET = %d", w.Code)
	}
	if w := hiddenCall(srv, "tok-admin", "PUT", "/kv/plain", "v"); w.Code != http.StatusNoContent {
		t.Fatalf("PUT of a key with no namespace = %d", w.Code)
	}
}

func TestHiddenScanListsOnlyTheOwnersKeysAndLimitCountsThose(t *testing.T) {
	srv, data := hiddenAccess(t, true, nil)
	for _, key := range []string{"alice/1", "alice/2", "alice/3", "bob/1", "bob/2", "bob/3", "bob/4", "alicex/9"} {
		_, _ = data.Set(key, []byte("v"), 0)
	}
	code, keys, truncated := hiddenScan(t, srv, "tok-alice", "")
	if code != 200 || strings.Join(keys, ",") != "alice/1,alice/2,alice/3" || truncated {
		t.Fatalf("scan = %d %v %v", code, keys, truncated)
	}
	code, keys, truncated = hiddenScan(t, srv, "tok-alice", "?limit=2")
	if code != 200 || strings.Join(keys, ",") != "alice/1,alice/2" || !truncated {
		t.Fatalf("scan with limit = %d %v %v", code, keys, truncated)
	}
	code, keys, _ = hiddenScan(t, srv, "tok-alice", "?prefix=alice/2")
	if code != 200 || strings.Join(keys, ",") != "alice/2" {
		t.Fatalf("scan with an inner prefix = %d %v", code, keys)
	}
}

func TestHiddenScanPrefixOutsideTheNamespaceIsForbidden(t *testing.T) {
	srv, _ := hiddenAccess(t, true, nil)
	for _, prefix := range []string{"bob/", "al", "alice", "alicex", "a", "%2F"} {
		if code, _, _ := hiddenScan(t, srv, "tok-alice", "?prefix="+prefix); code != http.StatusForbidden {
			t.Fatalf("prefix %q = %d, want 403", prefix, code)
		}
	}
}

func TestHiddenAdminScansEverythingButTheReservedKeys(t *testing.T) {
	srv, data := hiddenAccess(t, true, nil)
	_, _ = data.Set("alice/1", []byte("v"), 0)
	_, _ = data.Set("bob/1", []byte("v"), 0)
	code, keys, _ := hiddenScan(t, srv, "tok-admin", "")
	if code != 200 || strings.Join(keys, ",") != "alice/1,bob/1" {
		t.Fatalf("admin scan = %d %v", code, keys)
	}
}

func TestHiddenTheLimitOfAScanCountsOnlyKeysThatAreListed(t *testing.T) {
	for _, namespaces := range []bool{false, true} {
		srv, data := hiddenAccess(t, namespaces, nil)
		for _, key := range []string{"x/1", "x/2", "x/3"} {
			_, _ = data.Set(key, []byte("v"), 0)
		}
		code, keys, truncated := hiddenScan(t, srv, "tok-admin", "?limit=2")
		if code != 200 || strings.Join(keys, ",") != "x/1,x/2" || !truncated {
			t.Fatalf("namespaces=%v: scan = %d %v %v", namespaces, code, keys, truncated)
		}
		code, keys, truncated = hiddenScan(t, srv, "tok-admin", "?limit=3")
		if code != 200 || len(keys) != 3 || truncated {
			t.Fatalf("namespaces=%v: scan at the exact limit = %d %v %v", namespaces, code, keys, truncated)
		}
	}
}

func TestHiddenABatchJudgesEachOperation(t *testing.T) {
	srv, data := hiddenAccess(t, true, nil)
	_, _ = data.Set("alice/x", []byte("mine"), 0)
	_, _ = data.Set("bob/x", []byte("his"), 0)
	body := `[{"op":"get","key":"alice/x"},{"op":"get","key":"bob/x"},{"op":"set","key":"bob/y","value":"no"},{"op":"set","key":"alice/z","value":"yes"},{"op":"delete","key":"bob/x"},{"op":"delete","key":"alice/x"}]`
	w := hiddenCall(srv, "tok-alice", "POST", "/batch", body)
	if w.Code != http.StatusOK {
		t.Fatalf("batch = %d %s", w.Code, w.Body.String())
	}
	var results []Result
	if err := json.Unmarshal(w.Body.Bytes(), &results); err != nil {
		t.Fatal(err)
	}
	want := []int{200, 403, 403, 204, 403, 204}
	for i, status := range want {
		if results[i].Status != status {
			t.Fatalf("operation %d = %d, want %d (%+v)", i, results[i].Status, status, results)
		}
	}
	if results[0].Value != "mine" || results[1].Error != "forbidden" || results[2].Error != "forbidden" {
		t.Fatalf("results = %+v", results)
	}
	if e, err := data.Get("bob/x"); err != nil || string(e.Value) != "his" {
		t.Fatalf("a refused delete removed bob/x: %v %v", e, err)
	}
	if _, err := data.Get("bob/y"); err == nil {
		t.Fatal("a refused set stored bob/y")
	}
	if e, err := data.Get("alice/z"); err != nil || string(e.Value) != "yes" {
		t.Fatalf("alice/z = %v %v", e, err)
	}
}

func TestHiddenEveryRefusalIsCounted(t *testing.T) {
	srv, _ := hiddenAccess(t, true, nil)
	hiddenCall(srv, "tok-alice", "GET", "/kv/bob/x", "")
	hiddenCall(srv, "tok-alice", "PUT", "/kv/bob/x", "v")
	hiddenCall(srv, "tok-alice", "GET", "/scan?prefix=bob/", "")
	hiddenCall(srv, "tok-alice", "POST", "/batch", `[{"op":"get","key":"bob/x"},{"op":"delete","key":"bob/x"},{"op":"get","key":"alice/x"}]`)
	hiddenCall(srv, "tok-admin", "PUT", "/kv/token:x", "v")
	w := hiddenCall(srv, "tok-admin", "GET", "/metrics", "")
	if !strings.Contains(w.Body.String(), "forbidden 6\n") {
		t.Fatalf("metrics:\n%s", w.Body.String())
	}
}

func TestHiddenNothingIsConfinedWithoutTheSettingOrWithoutAuthentication(t *testing.T) {
	off, _ := hiddenAccess(t, false, nil)
	if w := hiddenCall(off, "tok-alice", "PUT", "/kv/bob/x", "v"); w.Code != http.StatusNoContent {
		t.Fatalf("namespaces off: PUT = %d", w.Code)
	}
	noAuth, _ := hiddenAccess(t, true, func(d *Deps) { d.Auth = nil })
	if w := hiddenCall(noAuth, "", "PUT", "/kv/bob/x", "v"); w.Code != http.StatusNoContent {
		t.Fatalf("no authentication: PUT = %d", w.Code)
	}
	if code, keys, _ := hiddenScan(t, noAuth, "", ""); code != 200 || len(keys) != 1 {
		t.Fatalf("no authentication: scan = %d %v", code, keys)
	}
}

func TestHiddenReservedKeysAreNeverServed(t *testing.T) {
	for _, namespaces := range []bool{false, true} {
		srv, data := hiddenAccess(t, namespaces, nil)
		_, _ = data.Set("plain", []byte("v"), 0)
		if w := hiddenCall(srv, "tok-admin", "GET", "/kv/token:tok-alice", ""); w.Code != http.StatusNotFound {
			t.Fatalf("namespaces=%v: GET = %d %q", namespaces, w.Code, w.Body.String())
		}
		if w := hiddenCall(srv, "tok-admin", "HEAD", "/kv/token:tok-alice", ""); w.Code != http.StatusNotFound {
			t.Fatalf("namespaces=%v: HEAD = %d", namespaces, w.Code)
		}
		hiddenForbidden(t, hiddenCall(srv, "tok-admin", "PUT", "/kv/token:evil", "alice"), "PUT")
		hiddenForbidden(t, hiddenCall(srv, "tok-admin", "DELETE", "/kv/token:tok-alice", ""), "DELETE")
		if _, err := data.Get("token:evil"); err == nil {
			t.Fatal("a token was written through the API")
		}
		if owner, err := auth.New(data).Owner("tok-alice"); err != nil || owner != "alice" {
			t.Fatalf("the token of alice was damaged: %q %v", owner, err)
		}
		for _, query := range []string{"", "?prefix=token:", "?prefix=tok", "?prefix=t"} {
			code, keys, _ := hiddenScan(t, srv, "tok-admin", query)
			if code != 200 {
				t.Fatalf("namespaces=%v: scan %q = %d", namespaces, query, code)
			}
			for _, key := range keys {
				if strings.HasPrefix(key, "token:") {
					t.Fatalf("namespaces=%v: scan %q lists %s", namespaces, query, key)
				}
			}
		}
		code, keys, _ := hiddenScan(t, srv, "tok-admin", "")
		if code != 200 || strings.Join(keys, ",") != "plain" {
			t.Fatalf("namespaces=%v: scan = %v", namespaces, keys)
		}
		w := hiddenCall(srv, "tok-admin", "POST", "/batch", `[{"op":"get","key":"token:tok-alice"},{"op":"set","key":"token:evil","value":"x"},{"op":"delete","key":"token:tok-alice"}]`)
		var results []Result
		if err := json.Unmarshal(w.Body.Bytes(), &results); err != nil {
			t.Fatal(err)
		}
		if results[0].Status != 404 || results[1].Status != 403 || results[2].Status != 403 {
			t.Fatalf("namespaces=%v: batch = %+v", namespaces, results)
		}
	}
}

func TestHiddenTheNamespaceAnswerComesBeforeTheReservedOne(t *testing.T) {
	srv, _ := hiddenAccess(t, true, nil)
	hiddenForbidden(t, hiddenCall(srv, "tok-alice", "GET", "/kv/token:tok-alice", ""), "GET")
	hiddenForbidden(t, hiddenCall(srv, "tok-alice", "DELETE", "/kv/token:tok-alice", ""), "DELETE")
}

func TestHiddenWithoutAuthenticationAClientIsItsHostWhateverThePort(t *testing.T) {
	now := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	srv, _ := hiddenAccess(t, false, func(d *Deps) {
		d.Auth = nil
		d.Limiter = limiter.New(1, 2, func() time.Time { return now })
	})
	status := func(remote string) int {
		r := httptest.NewRequest("GET", "/kv/k", nil)
		r.RemoteAddr = remote
		w := httptest.NewRecorder()
		srv.ServeHTTP(w, r)
		return w.Code
	}
	if status("192.0.2.7:1111") == http.StatusTooManyRequests || status("192.0.2.7:2222") == http.StatusTooManyRequests {
		t.Fatal("the first two requests of a host were limited")
	}
	if got := status("192.0.2.7:3333"); got != http.StatusTooManyRequests {
		t.Fatalf("a third request from the same host on a new port = %d, want 429", got)
	}
	if got := status("192.0.2.8:1111"); got == http.StatusTooManyRequests {
		t.Fatal("another host was limited")
	}
	if got := status("[2001:db8::1]:4000"); got == http.StatusTooManyRequests {
		t.Fatal("an IPv6 host was limited")
	}
	if got := status("2001:db8::1"); got == http.StatusTooManyRequests {
		t.Fatalf("an address without a port is its own client, got %d", got)
	}
}

func TestHiddenWithAuthenticationAClientIsTheOwner(t *testing.T) {
	now := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	srv, _ := hiddenAccess(t, true, func(d *Deps) { d.Limiter = limiter.New(1, 1, func() time.Time { return now }) })
	if w := hiddenCall(srv, "tok-alice", "GET", "/kv/alice/k", ""); w.Code == http.StatusTooManyRequests {
		t.Fatal("first request limited")
	}
	if w := hiddenCall(srv, "tok-alice", "GET", "/kv/alice/k", ""); w.Code != http.StatusTooManyRequests {
		t.Fatalf("second request of the same owner = %d, want 429", w.Code)
	}
	if w := hiddenCall(srv, "tok-bob", "GET", "/kv/bob/k", ""); w.Code == http.StatusTooManyRequests {
		t.Fatal("another owner shares the bucket")
	}
}

// hiddenSetQuota sets the quota field whatever whole-number type it was given.
func hiddenSetQuota(t *testing.T, cfg *config.Config, limit int) {
	t.Helper()
	field := reflect.ValueOf(cfg).Elem().FieldByName("MaxKeysPerOwner")
	if !field.IsValid() {
		t.Fatal("config.Config has no field MaxKeysPerOwner")
	}
	field.SetInt(int64(limit))
}

func hiddenQuota(t *testing.T, namespaces bool, limit int, mutate func(*Deps)) (*Server, *store.Store) {
	t.Helper()
	return hiddenAccess(t, namespaces, func(d *Deps) {
		hiddenSetQuota(t, &d.Config, limit)
		if mutate != nil {
			mutate(d)
		}
	})
}

func hiddenCallWith(h http.Handler, token, method, target, body string, headers ...string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, target, strings.NewReader(body))
	r.Header.Set("Authorization", "Bearer "+token)
	for i := 0; i+1 < len(headers); i += 2 {
		r.Header.Set(headers[i], headers[i+1])
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

func TestHiddenAConfinedOwnerCannotCreateKeysOverTheQuota(t *testing.T) {
	srv, _ := hiddenQuota(t, true, 2, nil)
	for _, key := range []string{"alice/1", "alice/2"} {
		if w := hiddenCall(srv, "tok-alice", "PUT", "/kv/"+key, "v"); w.Code != http.StatusNoContent {
			t.Fatalf("PUT %s = %d", key, w.Code)
		}
	}
	w := hiddenCall(srv, "tok-alice", "PUT", "/kv/alice/3", "v")
	if w.Code != http.StatusConflict || strings.TrimSpace(w.Body.String()) != `{"error":"quota exceeded"}` {
		t.Fatalf("PUT over the quota = %d %q", w.Code, w.Body.String())
	}
	if w := hiddenCall(srv, "tok-alice", "PUT", "/kv/alice/1", "new"); w.Code != http.StatusNoContent {
		t.Fatalf("rewriting a live key = %d", w.Code)
	}
	if w := hiddenCall(srv, "tok-alice", "DELETE", "/kv/alice/2", ""); w.Code != http.StatusNoContent {
		t.Fatalf("DELETE = %d", w.Code)
	}
	if w := hiddenCall(srv, "tok-alice", "PUT", "/kv/alice/3", "v"); w.Code != http.StatusNoContent {
		t.Fatalf("PUT after room was made = %d", w.Code)
	}
	if w := hiddenCall(srv, "tok-bob", "PUT", "/kv/bob/1", "v"); w.Code != http.StatusNoContent {
		t.Fatalf("another owner has a quota of its own: %d", w.Code)
	}
}

func TestHiddenTheQuotaCountsRefusalsApartFromForbiddenOnes(t *testing.T) {
	srv, _ := hiddenQuota(t, true, 1, nil)
	hiddenCall(srv, "tok-alice", "PUT", "/kv/alice/1", "v")
	hiddenCall(srv, "tok-alice", "PUT", "/kv/alice/2", "v")
	hiddenCall(srv, "tok-alice", "PUT", "/kv/alice/3", "v")
	hiddenCall(srv, "tok-alice", "PUT", "/kv/bob/1", "v")
	text := hiddenCall(srv, "tok-admin", "GET", "/metrics", "").Body.String()
	if !strings.Contains(text, "quota_exceeded 2\n") || !strings.Contains(text, "forbidden 1\n") {
		t.Fatalf("metrics:\n%s", text)
	}
}

func TestHiddenAdminAndUnconfinedRequestsAreNotLimited(t *testing.T) {
	srv, _ := hiddenQuota(t, true, 1, nil)
	for _, key := range []string{"a/1", "a/2", "a/3"} {
		if w := hiddenCall(srv, "tok-admin", "PUT", "/kv/"+key, "v"); w.Code != http.StatusNoContent {
			t.Fatalf("admin PUT %s = %d", key, w.Code)
		}
	}
	off, _ := hiddenQuota(t, false, 1, nil)
	for _, key := range []string{"alice/1", "alice/2", "other"} {
		if w := hiddenCall(off, "tok-alice", "PUT", "/kv/"+key, "v"); w.Code != http.StatusNoContent {
			t.Fatalf("namespaces off: PUT %s = %d", key, w.Code)
		}
	}
	noAuth, _ := hiddenQuota(t, true, 1, func(d *Deps) { d.Auth = nil })
	for _, key := range []string{"x", "y"} {
		if w := hiddenCall(noAuth, "", "PUT", "/kv/"+key, "v"); w.Code != http.StatusNoContent {
			t.Fatalf("no authentication: PUT %s = %d", key, w.Code)
		}
	}
}

func TestHiddenAnExpiredKeyCountsAsAbsentAtItsInstant(t *testing.T) {
	now := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }
	data := store.New(store.WithClock(clock))
	a := auth.New(data)
	_ = a.Issue("tok-alice", "alice", 0)
	cfg := config.Default()
	cfg.Namespaces = true
	hiddenSetQuota(t, &cfg, 1)
	srv := New(Deps{Config: cfg, Store: data, Auth: a})
	if w := hiddenCall(srv, "tok-alice", "PUT", "/kv/alice/1?ttl=10s", "v"); w.Code != http.StatusNoContent {
		t.Fatalf("PUT = %d", w.Code)
	}
	if w := hiddenCall(srv, "tok-alice", "PUT", "/kv/alice/2", "v"); w.Code != http.StatusConflict {
		t.Fatalf("PUT while the first key is live = %d", w.Code)
	}
	now = now.Add(10 * time.Second)
	if w := hiddenCall(srv, "tok-alice", "PUT", "/kv/alice/2", "v"); w.Code != http.StatusNoContent {
		t.Fatalf("PUT at the instant the first key expired = %d", w.Code)
	}
	if w := hiddenCall(srv, "tok-alice", "PUT", "/kv/alice/1", "again"); w.Code != http.StatusConflict {
		t.Fatalf("an expired key written again is a creation = %d", w.Code)
	}
}

func TestHiddenACompareAndSetThatCreatesIsACreation(t *testing.T) {
	srv, _ := hiddenQuota(t, true, 1, nil)
	first := hiddenCallWith(srv, "tok-alice", "PUT", "/kv/alice/1", "v", "If-Match", "0")
	if first.Code != http.StatusNoContent {
		t.Fatalf("first creation = %d", first.Code)
	}
	if w := hiddenCallWith(srv, "tok-alice", "PUT", "/kv/alice/2", "v", "If-Match", "0"); w.Code != http.StatusConflict {
		t.Fatalf("creation over the quota = %d", w.Code)
	}
	if w := hiddenCallWith(srv, "tok-alice", "PUT", "/kv/alice/1", "v", "If-Match", first.Header().Get("ETag")); w.Code != http.StatusNoContent {
		t.Fatalf("a compare-and-set of a live key = %d", w.Code)
	}
}

func TestHiddenABatchCountsTheKeysItCreated(t *testing.T) {
	srv, data := hiddenQuota(t, true, 2, nil)
	_, _ = data.Set("alice/old", []byte("v"), 0)
	body := `[{"op":"set","key":"alice/a","value":"1"},{"op":"set","key":"alice/b","value":"2"},{"op":"set","key":"alice/old","value":"3"},{"op":"delete","key":"alice/old"},{"op":"set","key":"alice/b","value":"4"},{"op":"set","key":"alice/c","value":"5"}]`
	w := hiddenCall(srv, "tok-alice", "POST", "/batch", body)
	var results []Result
	if err := json.Unmarshal(w.Body.Bytes(), &results); err != nil {
		t.Fatal(err)
	}
	want := []int{204, 409, 204, 204, 204, 409}
	for i, status := range want {
		if results[i].Status != status {
			t.Fatalf("operation %d = %d, want %d (%+v)", i, results[i].Status, status, results)
		}
	}
	if results[1].Error != "quota exceeded" || results[5].Error != "quota exceeded" {
		t.Fatalf("results = %+v", results)
	}
	for _, key := range []string{"alice/a", "alice/b"} {
		if _, err := data.Get(key); err != nil {
			t.Fatalf("%s was not stored: %v", key, err)
		}
	}
	if _, err := data.Get("alice/c"); err == nil {
		t.Fatal("alice/c was stored over the quota")
	}
	text := hiddenCall(srv, "tok-admin", "GET", "/metrics", "").Body.String()
	if !strings.Contains(text, "quota_exceeded 2\n") || strings.Contains(text, "forbidden") {
		t.Fatalf("metrics:\n%s", text)
	}
}

func TestHiddenWhoamiNamesTheOwnerAndTheNamespace(t *testing.T) {
	srv, _ := hiddenAccess(t, true, nil)
	who := func(h http.Handler, token string) (int, map[string]string) {
		w := hiddenCall(h, token, "GET", "/whoami", "")
		var got map[string]string
		_ = json.Unmarshal(w.Body.Bytes(), &got)
		return w.Code, got
	}
	for token, want := range map[string][2]string{"tok-alice": {"alice", "alice/"}, "tok-admin": {"admin", ""}} {
		code, got := who(srv, token)
		if code != http.StatusOK || len(got) != 2 || got["owner"] != want[0] || got["namespace"] != want[1] {
			t.Fatalf("%s: /whoami = %d %v, want %v", token, code, got, want)
		}
	}
	off, _ := hiddenAccess(t, false, nil)
	if code, got := who(off, "tok-alice"); code != http.StatusOK || got["owner"] != "alice" || got["namespace"] != "" {
		t.Fatalf("namespaces off: %d %v", code, got)
	}
	if w := hiddenCall(srv, "tok-nobody", "GET", "/whoami", ""); w.Code != http.StatusUnauthorized {
		t.Fatalf("a token that is not known = %d", w.Code)
	}
	plain, _ := hiddenAccess(t, true, func(d *Deps) { d.Auth = nil })
	w := hiddenCall(plain, "", "GET", "/whoami", "")
	if w.Code != http.StatusNotFound || strings.TrimSpace(w.Body.String()) != `{"error":"no such route"}` {
		t.Fatalf("without authentication = %d %q", w.Code, w.Body.String())
	}
}

func TestHiddenWhoamiCountsAsARequestAndIsRateLimited(t *testing.T) {
	now := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	srv, _ := hiddenAccess(t, true, func(d *Deps) { d.Limiter = limiter.New(1, 1, func() time.Time { return now }) })
	if w := hiddenCall(srv, "tok-alice", "GET", "/whoami", ""); w.Code != http.StatusOK {
		t.Fatalf("first = %d", w.Code)
	}
	if w := hiddenCall(srv, "tok-alice", "GET", "/whoami", ""); w.Code != http.StatusTooManyRequests {
		t.Fatalf("second = %d", w.Code)
	}
	text := hiddenCall(srv, "tok-admin", "GET", "/metrics", "").Body.String()
	if !strings.Contains(text, "requests 3\n") || !strings.Contains(text, "rate_limited 1\n") {
		t.Fatalf("metrics:\n%s", text)
	}
}

func TestHiddenEveryAnswerToAnAuthenticatedRequestNamesItsOwner(t *testing.T) {
	now := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	srv, _ := hiddenQuota(t, true, 1, func(d *Deps) { d.Limiter = limiter.New(1, 6, func() time.Time { return now }) })
	checks := []struct {
		method, target, token string
		code                  int
	}{
		{"PUT", "/kv/alice/1", "tok-alice", 204},
		{"GET", "/kv/alice/1", "tok-alice", 200},
		{"GET", "/kv/alice/none", "tok-alice", 404},
		{"GET", "/kv/bob/1", "tok-alice", 403},
		{"PUT", "/kv/alice/2", "tok-alice", 409},
		{"GET", "/scan", "tok-alice", 200},
	}
	for _, check := range checks {
		w := hiddenCall(srv, check.token, check.method, check.target, "v")
		if w.Code != check.code || w.Header().Get("X-Owner") != "alice" {
			t.Fatalf("%s %s = %d with X-Owner %q, want %d and alice", check.method, check.target, w.Code, w.Header().Get("X-Owner"), check.code)
		}
	}
	if w := hiddenCall(srv, "tok-alice", "GET", "/kv/alice/1", ""); w.Code != http.StatusTooManyRequests || w.Header().Get("X-Owner") != "alice" {
		t.Fatalf("a rate limited answer = %d with X-Owner %q", w.Code, w.Header().Get("X-Owner"))
	}
	if w := hiddenCall(srv, "tok-admin", "GET", "/scan", ""); w.Header().Get("X-Owner") != "admin" {
		t.Fatalf("admin: X-Owner %q", w.Header().Get("X-Owner"))
	}
	if w := hiddenCall(srv, "", "GET", "/healthz", ""); w.Header().Get("X-Owner") != "" {
		t.Fatalf("/healthz carries X-Owner %q", w.Header().Get("X-Owner"))
	}
	if w := hiddenCall(srv, "tok-nobody", "GET", "/scan", ""); w.Code != http.StatusUnauthorized || w.Header().Get("X-Owner") != "" {
		t.Fatalf("an unknown token = %d with X-Owner %q", w.Code, w.Header().Get("X-Owner"))
	}
}
