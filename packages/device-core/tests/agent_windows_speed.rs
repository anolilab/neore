//! What a PowerShell start costs in the agent's cleared environment, as an opt-in check: wall-clock limits are not for a shared runner's default run, so it runs only with `NEORE_REQUIRE_FAST_START=1` (the Windows CI step sets it) and alone, because it changes the process's environment.
//!
//! **Nothing here could be run where it was written** (the code was written on macOS and Linux and only type-checked for
//! Windows): `windows-latest` is the evidence. Each test is small and says what failed and what it saw.
//!
//! `NEORE_REQUIRE_FAST_START=1 cargo test --no-default-features --features agent --test agent_windows_speed -- --test-threads=1`
#![cfg(all(feature = "agent", windows))]

#[path = "common/acp_binary.rs"]
mod acp_binary;
#[path = "common/http_mock.rs"]
mod http_mock;
#[path = "common/model_mock.rs"]
mod model_mock;
#[path = "common/toolkit.rs"]
mod toolkit;
#[path = "common/windows.rs"]
mod windows_common;
#[path = "common/windows_process.rs"]
mod windows_process;

use std::time::Instant;

use device_core::shell::Dialect;
use windows_common::ps;

/// Puts a variable back when the test that removed it is over, however it ends.
struct Restore(&'static str, Option<std::ffi::OsString>);

impl Drop for Restore {
    fn drop(&mut self) {
        match self.1.take() {
            Some(value) => std::env::set_var(self.0, value),
            None => std::env::remove_var(self.0),
        }
    }
}

/// The assertion on what a start costs, uncontended, as the agent starts a shell: environment cleared, in its job, with its
/// wrapper. Windows PowerShell 5.1 must start in under 5 s and PowerShell 7 in under 3 s, in two situations: with the
/// runner's own prebuilt module-analysis cache path passed through (the product path on this machine) and without it (what
/// an ordinary person's machine has, so the system module folders alone must be what keeps 5.1 quick).
#[test]
fn a_start_in_the_agents_cleared_environment_is_quick() {
    // Wall-clock limits are not for a shared runner's default run: only where the person who runs the suite asks for them.
    if std::env::var_os("NEORE_REQUIRE_FAST_START").is_none_or(|value| value != "1") {
        eprintln!("skipped: set NEORE_REQUIRE_FAST_START=1 to check the start times");

        return;
    }

    let mut seen = Vec::new();
    let mut measure = |situation: &str| {
        for (dialect, limit) in [
            (Dialect::PowerShell51, 5.0f32),
            (Dialect::PowerShell, 3.0f32),
        ] {
            for _ in 0..2 {
                let started = Instant::now();
                let done = ps(dialect, "Write-Output ok");
                let seconds = started.elapsed().as_secs_f32();

                eprintln!("START {dialect:?} cleared, {situation}: {seconds:.2} s");
                assert_eq!(done.output.trim(), "ok");
                seen.push((situation.to_owned(), dialect, limit, seconds));
            }
        }
    };

    measure("with the cache path the machine sets");

    {
        let _restore = Restore(
            "PSModuleAnalysisCachePath",
            std::env::var_os("PSModuleAnalysisCachePath"),
        );

        std::env::remove_var("PSModuleAnalysisCachePath");
        measure("without a cache path");
    }

    let slow: Vec<_> = seen
        .iter()
        .filter(|(_, _, limit, seconds)| seconds >= limit)
        .collect();

    assert!(
        slow.is_empty(),
        "starts slower than their limit (situation, dialect, limit in s, seconds): {slow:?}; all: {seen:?}"
    );
}
