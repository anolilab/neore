//! Waiting for a process, for tests that start one and end it.
#![allow(dead_code)]

use std::process::Command;
use std::time::{Duration, Instant};

/// Whether a process whose command line holds `marker` is running (`pgrep -f`).
pub fn running(marker: &str) -> bool {
    Command::new("pgrep")
        .args(["-f", marker])
        .output()
        .map(|output| output.status.success())
        .unwrap_or(false)
}

/// Waits up to 10 s for `condition`, and panics with `what` when it does not come true.
pub fn wait_for(what: &str, mut condition: impl FnMut() -> bool) {
    let until = Instant::now() + Duration::from_secs(10);

    while Instant::now() < until {
        if condition() {
            return;
        }

        std::thread::sleep(Duration::from_millis(20));
    }

    panic!("{what}");
}
