package server

import (
	"fmt"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"regexp"
)

const requestIDHeader = "X-Request-Id"

var okID = regexp.MustCompile(`^[A-Za-z0-9._-]{1,64}$`)

type logged struct {
	http.ResponseWriter
	sent int
}

func (l *logged) WriteHeader(code int) {
	if l.sent == 0 {
		l.sent = code
	}
	l.ResponseWriter.WriteHeader(code)
}

func (l *logged) Write(b []byte) (int, error) {
	if l.sent == 0 {
		l.sent = 200
	}
	return l.ResponseWriter.Write(b)
}

func (l *logged) Unwrap() http.ResponseWriter { return l.ResponseWriter }

func withRequestID(log *slog.Logger, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id := fmt.Sprintf("%016x", rand.Uint64())
		if given := r.Header.Values(requestIDHeader); len(given) == 1 && okID.MatchString(given[0]) {
			id = given[0]
		}
		w.Header().Set(requestIDHeader, id)
		lw := &logged{ResponseWriter: w}
		defer func() {
			code := lw.sent
			if code == 0 {
				code = 200
			}
			log.Info("request", "method", r.Method, "path", r.URL.Path, "status", code, "request_id", id)
		}()
		next.ServeHTTP(lw, r)
	})
}
