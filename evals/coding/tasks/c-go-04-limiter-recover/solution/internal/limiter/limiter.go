// Package limiter is a per-client token bucket.
//
// A client starts with a full bucket of Burst tokens. Each request takes one token; tokens come back at Rate per second up to Burst.
// A Rate of zero disables the limiter: every request is allowed. Clients are told apart by an opaque string (the server uses the API token, or the remote address).
package limiter

import (
	"sync"
	"time"
)

// Clock supplies the current time; tests replace it.
type Clock func() time.Time

type bucket struct {
	tokens float64
	last   time.Time
}

// Limiter hands out tokens per client.
type Limiter struct {
	mu      sync.Mutex
	rate    float64
	burst   float64
	clock   Clock
	buckets map[string]*bucket
	// overrides holds a burst of its own for some clients (SetBurst); the others use burst.
	overrides map[string]float64
}

// New returns a limiter allowing rate requests per second with bursts of up to burst.
func New(rate float64, burst int, clock Clock) *Limiter {
	if clock == nil {
		clock = time.Now
	}
	return &Limiter{rate: rate, burst: float64(burst), clock: clock, buckets: map[string]*bucket{}, overrides: map[string]float64{}}
}

// Allow takes one token from the client's bucket and reports whether there was one.
func (l *Limiter) Allow(client string) bool {
	if l.rate == 0 {
		return true
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	b := l.refill(client)
	if b.tokens < 1 {
		return false
	}
	b.tokens--
	return true
}

// Remaining returns the whole tokens the client has left, without taking one.
func (l *Limiter) Remaining(client string) int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return int(l.refill(client).tokens)
}

// refill brings the client's bucket up to date and returns it; the caller holds the lock.
func (l *Limiter) refill(client string) *bucket {
	now := l.clock()
	b, ok := l.buckets[client]
	if !ok {
		b = &bucket{tokens: l.burstFor(client), last: now}
		l.buckets[client] = b
		return b
	}
	b.tokens += now.Sub(b.last).Seconds() * l.rate
	if limit := l.burstFor(client); b.tokens > limit {
		b.tokens = limit
	}
	b.last = now
	return b
}

// SetBurst gives one client a burst of its own. A burst of zero or less removes the override, so the client uses the default burst again.
func (l *Limiter) SetBurst(client string, burst int) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if burst <= 0 {
		delete(l.overrides, client)
		return
	}
	l.overrides[client] = float64(burst)
}

// Burst returns the burst that applies to the client.
func (l *Limiter) Burst(client string) int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return int(l.burstFor(client))
}

// burstFor returns the client's own burst, or the default; the caller holds the lock.
func (l *Limiter) burstFor(client string) float64 {
	if own, ok := l.overrides[client]; ok {
		return own
	}
	return l.burst
}

// Clients returns the identifiers the limiter has seen, in no particular order.
func (l *Limiter) Clients() []string {
	l.mu.Lock()
	defer l.mu.Unlock()
	out := make([]string, 0, len(l.buckets))
	for name := range l.buckets {
		out = append(out, name)
	}
	return out
}

// Forget drops a client's bucket, giving it a full one on its next request.
func (l *Limiter) Forget(client string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.buckets, client)
}
