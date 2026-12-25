//! The confinement of the first-party agent's PowerShell on Windows (S1w-b), against the real mechanisms: which tier this machine
//! gets, what a confined command can and cannot do (the Windows forms of the sandbox tests), that the folders are as they were
//! afterwards, and that a crashed session is undone at the next start.
//!
//! One test binary in modules: [`fixture`] (the folders the probes run against), [`matrix`] (the probe table and the commands that
//! run in a tier), [`lifecycle`] (the decision, the refusals, the launcher), [`recovery`] (a second process plays an agent that
//! is killed). They share the process-wide session and the forced tier, so they run **one at a time** (`--test-threads=1`).
//!
//! **What is evidence.** `windows-latest` (Windows Server 2025: no process container, so the AppContainer fallback) and
//! `windows-11-arm` (Windows 11 25H2: the container) are the only runs. `NEORE_EXPECT_TIER` (`container` or `appcontainer`) makes a
//! runner assert which tier it decided on, and `container` also makes the container's tests a failure, not a skip, where it is
//! missing. **Both runners' accounts are elevated administrators**, so a user who cannot change `C:\Users`'s descriptor is not
//! represented here; that user was measured by hand on x64 Windows 10 and 11 (docs/agents/windows-confinement.md, "Measured on x64
//! clients, 2026-12-23"): Tier B cannot enter an approved folder below `C:\Users` for them (the spike had measured that both tiers
//! confine a process from the administrator's token as one from a limited user's).
//!
//! The binary needs no agent, so the feature that builds it (`windows-confinement-tests`) pulls in no network stack.
//!
//! `cargo test --no-default-features --features windows-confinement-tests --test winconfine_windows -- --test-threads=1`
#![cfg(windows)]

#[path = "../common/windows_process.rs"]
mod windows_process;

mod fixture;
mod lifecycle;
mod machine;
mod matrix;
mod nul_access;
mod recovery;
mod standard_user;

use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, Once};
use std::time::{Duration, Instant};

use device_core::sandbox::{self, NetworkTier, Policy};
use device_core::shell::{self, Dialect, RunOptions, ShellOutput};
use device_core::winconfine::{self, Tier};

static SERIAL: Mutex<()> = Mutex::new(());
static SETUP: Once = Once::new();

/// The folder this binary (and the child processes it starts) keeps its data folder in. The data folder is a folder of it, so a test
/// can approve this one and ask for what an approved folder that holds the data folder gets.
pub(crate) fn data_root() -> PathBuf {
    std::env::var_os("NEORE_CONFINE_TEST_ROOT").map_or_else(
        || std::env::temp_dir().join(format!("neore-confine-root-{}", std::process::id())),
        PathBuf::from,
    )
}

pub(crate) fn data_dir() -> PathBuf {
    data_root().join("data")
}

/// Sets the confinement up as the agent's start does, once, and returns the guard that keeps the tests one at a time.
pub(crate) fn setup() -> Serial {
    let guard = SERIAL
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());

    SETUP.call_once(|| {
        let data = data_dir();

        std::fs::create_dir_all(&data).unwrap();
        assert!(winconfine::configure(winconfine::Config {
            launcher: PathBuf::from(env!("CARGO_BIN_EXE_neore-host")),
            data_dir: data,
        }));
    });
    winconfine::force_tier(None);

    Serial(guard)
}

/// Keeps the tests one at a time, and leaves nothing of one for the next: a test that fails halfway (a panic) still ends the Tier B
/// session it started, whose lock would otherwise refuse every later test that needs the tier.
pub(crate) struct Serial(#[allow(dead_code)] MutexGuard<'static, ()>);

impl Drop for Serial {
    fn drop(&mut self) {
        winconfine::end_session();
        winconfine::force_tier(None);
        winconfine::force_no_preflight(false);
    }
}

/// The tier this runner is said to decide on (`NEORE_EXPECT_TIER`).
pub(crate) fn expected_tier() -> Option<String> {
    std::env::var("NEORE_EXPECT_TIER").ok()
}

/// Whether the process container is on this machine; a test that needs it says so aloud and returns when it is not, and fails where
/// the runner is said to decide on it.
pub(crate) fn has_container(what: &str) -> bool {
    let has = winconfine::decision().tier == Tier::Container;

    if !has {
        assert!(
            expected_tier().as_deref() != Some("container"),
            "{what}: the process container is expected here and is not available: {}",
            winconfine::decision().summary()
        );
        eprintln!(
            "SKIPPED {what}: no process container on this machine ({})",
            winconfine::decision().reason
        );
    }

    has
}

pub(crate) fn policy(roots: &[PathBuf], network: NetworkTier) -> Policy {
    let mut policy = Policy::for_roots(roots, sandbox::home().as_deref());

    policy.network = network;
    policy
}

/// A confined run of one command line. `fallback` is the person having turned "Require sandbox" off.
pub(crate) fn run(
    dialect: Dialect,
    line: &str,
    cwd: &Path,
    policy: &Policy,
    fallback: bool,
) -> Result<ShellOutput, String> {
    shell::run_with(
        line,
        cwd,
        &RunOptions {
            timeout: Duration::from_secs(240),
            cap: 64 * 1024,
            spawn: shell::SpawnSpec {
                sandbox: Some(policy),
                clear_env: true,
                dialect: dialect,
                require_job: true,
                fallback_unsandboxed: fallback,
            },
            owner: None,
        },
    )
}

/// The command's own words, or a panic that says what ran and what came back.
pub(crate) fn say(dialect: Dialect, line: &str, cwd: &Path, policy: &Policy) -> String {
    let started = Instant::now();
    let done = run(dialect, line, cwd, policy, false)
        .unwrap_or_else(|error| panic!("{dialect:?} could not run {line:?}: {error}"));

    // Where the time of a run goes: one line per command, read from the CI log.
    eprintln!(
        "TIMING {:.1} s {dialect:?}: {}",
        started.elapsed().as_secs_f32(),
        line.lines()
            .next()
            .unwrap_or("")
            .chars()
            .take(60)
            .collect::<String>()
    );

    assert!(
        !done.timed_out,
        "{dialect:?} ran out of its time after {:.1} s: {line:?}\n{}",
        started.elapsed().as_secs_f32(),
        done.output
    );

    done.output
}
