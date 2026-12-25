package server

import (
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"kvd.example/kvd/internal/auth"
	"kvd.example/kvd/internal/limiter"
	"kvd.example/kvd/internal/store"
)

func TestHiddenLimitsReportsTheCaller(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	lim := limiter.New(1, 5, func() time.Time { return now })
	srv, _ := newServer(t, func(d *Deps) { d.Limiter = lim })
	w := do(srv, "GET", "/limits", "")
	if w.Code != http.StatusOK {
		t.Fatalf("GET /limits = %d", w.Code)
	}
	var body struct {
		Client    string `json:"client"`
		Remaining int    `json:"remaining"`
		Burst     int    `json:"burst"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body.Client != "192.0.2.1:1234" || body.Remaining != 4 || body.Burst != 5 {
		t.Fatalf("body = %+v, want the remote address, 4 left after this request, burst 5", body)
	}
}

func TestHiddenLimitsUsesTheTokenOwnerAndTheirBurst(t *testing.T) {
	a := auth.New(store.New())
	a.Issue("secret", "ada", 0)
	now := time.Unix(1_800_000_000, 0)
	lim := limiter.New(1, 2, func() time.Time { return now })
	lim.SetBurst("ada", 9)
	srv, _ := newServer(t, func(d *Deps) { d.Auth = a; d.Limiter = lim })
	w := do(srv, "GET", "/limits", "", "Authorization", "Bearer secret")
	var body map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil || w.Code != http.StatusOK {
		t.Fatalf("GET /limits = %d, %v", w.Code, err)
	}
	if body["client"] != "ada" || body["remaining"] != float64(8) || body["burst"] != float64(9) {
		t.Fatalf("body = %v", body)
	}
	if w := do(srv, "GET", "/limits", ""); w.Code != http.StatusUnauthorized {
		t.Fatalf("without a token = %d", w.Code)
	}
}

func TestHiddenLimitsWithoutLimiterIs404(t *testing.T) {
	srv, _ := newServer(t, nil)
	if w := do(srv, "GET", "/limits", ""); w.Code != http.StatusNotFound {
		t.Fatalf("GET /limits with no limiter = %d", w.Code)
	}
}

func TestHiddenLimitsCountsAsARequest(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	lim := limiter.New(1, 2, func() time.Time { return now })
	srv, _ := newServer(t, func(d *Deps) { d.Limiter = lim })
	do(srv, "GET", "/limits", "")
	do(srv, "GET", "/limits", "")
	if w := do(srv, "GET", "/limits", ""); w.Code != http.StatusTooManyRequests {
		t.Fatalf("third /limits with a burst of 2 = %d", w.Code)
	}
}
