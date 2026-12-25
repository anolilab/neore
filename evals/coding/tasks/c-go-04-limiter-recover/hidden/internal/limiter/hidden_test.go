package limiter

import (
	"testing"
	"time"
)

func TestHiddenBurstOverrideAppliesToOneClient(t *testing.T) {
	l, _ := newTest(1, 3)
	l.SetBurst("vip", 7)
	if got := l.Remaining("vip"); got != 7 {
		t.Fatalf("vip starts with %d tokens, want 7", got)
	}
	if got := l.Remaining("other"); got != 3 {
		t.Fatalf("other starts with %d tokens, want the default 3", got)
	}
	if l.Burst("vip") != 7 || l.Burst("other") != 3 {
		t.Fatalf("Burst = %d and %d", l.Burst("vip"), l.Burst("other"))
	}
}

func TestHiddenLargerBurstRefillsToTheNewCap(t *testing.T) {
	l, c := newTest(10, 2)
	l.Allow("a")
	l.SetBurst("a", 10)
	c.now = c.now.Add(time.Hour)
	if got := l.Remaining("a"); got != 10 {
		t.Fatalf("Remaining = %d, want the burst of 10 set for this client", got)
	}
}

func TestHiddenSmallerBurstCapsTheBucket(t *testing.T) {
	l, _ := newTest(1, 5)
	l.Allow("a")
	l.SetBurst("a", 2)
	if got := l.Remaining("a"); got != 2 {
		t.Fatalf("Remaining = %d, want the bucket capped at the new burst of 2", got)
	}
}

func TestHiddenZeroOrLessRemovesTheOverride(t *testing.T) {
	for _, burst := range []int{0, -3} {
		l, c := newTest(10, 4)
		l.SetBurst("a", 9)
		l.Allow("a")
		l.SetBurst("a", burst)
		if l.Burst("a") != 4 {
			t.Fatalf("after SetBurst(%d) Burst = %d, want the default 4", burst, l.Burst("a"))
		}
		c.now = c.now.Add(time.Hour)
		if got := l.Remaining("a"); got != 4 {
			t.Fatalf("after SetBurst(%d) Remaining = %d, want 4", burst, got)
		}
	}
}

func TestHiddenOverrideDrivesAllow(t *testing.T) {
	l, _ := newTest(1, 1)
	l.SetBurst("a", 3)
	for i := 0; i < 3; i++ {
		if !l.Allow("a") {
			t.Fatalf("request %d refused inside the burst of 3", i+1)
		}
	}
	if l.Allow("a") {
		t.Fatal("a fourth request must be refused")
	}
}
