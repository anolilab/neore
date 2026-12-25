package limiter

import (
	"sort"
	"testing"
	"time"
)

type clock struct{ now time.Time }

func (c *clock) Now() time.Time { return c.now }

func newTest(rate float64, burst int) (*Limiter, *clock) {
	c := &clock{now: time.Unix(1_700_000_000, 0)}
	return New(rate, burst, c.Now), c
}

func TestBurstThenRefuse(t *testing.T) {
	l, _ := newTest(1, 3)
	for i := 0; i < 3; i++ {
		if !l.Allow("a") {
			t.Fatalf("request %d refused inside the burst", i+1)
		}
	}
	if l.Allow("a") {
		t.Fatal("fourth request allowed with an empty bucket")
	}
}

func TestRefillOverTime(t *testing.T) {
	l, c := newTest(2, 2)
	l.Allow("a")
	l.Allow("a")
	if l.Allow("a") {
		t.Fatal("empty bucket allowed a request")
	}
	c.now = c.now.Add(500 * time.Millisecond)
	if !l.Allow("a") {
		t.Fatal("half a second at 2 per second must refill one token")
	}
	if l.Allow("a") {
		t.Fatal("only one token had come back")
	}
}

func TestRefillCapsAtBurst(t *testing.T) {
	l, c := newTest(10, 2)
	l.Allow("a")
	c.now = c.now.Add(time.Hour)
	if got := l.Remaining("a"); got != 2 {
		t.Fatalf("Remaining = %d, want the burst of 2", got)
	}
}

func TestClientsAreIndependent(t *testing.T) {
	l, _ := newTest(1, 1)
	if !l.Allow("a") || !l.Allow("b") {
		t.Fatal("two clients must not share a bucket")
	}
	if l.Allow("a") {
		t.Fatal("a's bucket was already empty")
	}
}

func TestZeroRateDisables(t *testing.T) {
	l, _ := newTest(0, 0)
	for i := 0; i < 100; i++ {
		if !l.Allow("a") {
			t.Fatal("a zero rate must allow everything")
		}
	}
}

func TestRemainingDoesNotTake(t *testing.T) {
	l, _ := newTest(1, 4)
	l.Allow("a")
	if l.Remaining("a") != 3 || l.Remaining("a") != 3 {
		t.Fatal("Remaining must not take a token")
	}
}

func TestClientsAndForget(t *testing.T) {
	l, _ := newTest(1, 1)
	l.Allow("b")
	l.Allow("a")
	names := l.Clients()
	sort.Strings(names)
	if len(names) != 2 || names[0] != "a" || names[1] != "b" {
		t.Fatalf("Clients = %v", names)
	}
	l.Forget("a")
	if !l.Allow("a") {
		t.Fatal("a forgotten client starts with a full bucket")
	}
}
