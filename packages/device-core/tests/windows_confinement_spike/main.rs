//! A measurement spike for the Windows confinement of the first-party agent: what an AppContainer (Tier B), a job object with a
//! restricted token (Tier C) and the operating system's own process container (Tier A) do and do not stop, measured on a real
//! Windows runner. It is a probe, not the mechanism, and it is outside every shipped binary: `harness = false`, behind the
//! `confinement-spike` feature, run only by `.github/workflows/windows-confinement-spike.yml`.
//!
//! `cargo test --no-default-features --features confinement-spike --test windows_confinement_spike`
//!
//! With no argument it runs everything and writes `report.jsonl` and `report.md` to `SPIKE_REPORT_DIR`. With an argument it is
//! one of its own helpers: `probe` (started inside the confinement being measured), or a child that the crash tests kill.
//! Nothing here asserts: a finding is a row saying what was expected and what was seen. Only a broken harness fails the run.

#[cfg(not(windows))]
fn main() {
    println!("the Windows confinement spike runs on Windows only");
}

#[cfg(windows)]
mod acl;
#[cfg(windows)]
mod container;
#[cfg(windows)]
mod crash;
#[cfg(windows)]
mod env;
#[cfg(windows)]
mod journal;
#[cfg(windows)]
mod launcher;
#[cfg(windows)]
mod matrix;
#[cfg(windows)]
mod probe;
#[cfg(windows)]
mod psec;
#[cfg(windows)]
mod report;
#[cfg(windows)]
mod sys;
#[cfg(windows)]
mod tier_a;

#[cfg(windows)]
fn section(name: &str, body: impl FnOnce()) {
    use std::panic::{catch_unwind, AssertUnwindSafe};

    println!("SECTION {name} begins");

    if let Err(payload) = catch_unwind(AssertUnwindSafe(body)) {
        let text = payload
            .downcast_ref::<String>()
            .cloned()
            .or_else(|| payload.downcast_ref::<&str>().map(|s| (*s).to_owned()))
            .unwrap_or_else(|| "a panic".into());

        report::fact(
            "harness",
            &format!("section {name}"),
            "",
            "ran to the end",
            &format!("PANIC: {text}"),
        );
    }

    println!("SECTION {name} ends");
}

#[cfg(windows)]
fn main() {
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    let rest = arguments.get(1..).unwrap_or(&[]);

    match arguments.first().map(String::as_str) {
        Some("probe") => std::process::exit(probe::run(rest)),
        Some("container-launch") => std::process::exit(launcher::run(rest)),
        Some("grant-child") => std::process::exit(crash::grant_child(rest)),
        Some("revoke-child") => std::process::exit(crash::revoke_child(rest)),
        Some("profile-child") => std::process::exit(crash::profile_child(rest)),
        _ => {}
    }

    // The libtest flags `cargo test` may pass are of no use here and are ignored.
    let only: Option<String> = std::env::var("SPIKE_ONLY").ok();
    let wanted = |name: &str| {
        only.as_deref()
            .is_none_or(|only| only.split(',').any(|part| part == name))
    };
    // A report from an earlier run in the same folder would be appended to.
    let _ = std::fs::remove_file(report::dir().join("report.jsonl"));

    let mut fixtures = matrix::Fx::new();

    if wanted("env") {
        section("env", env::run);
    }

    if wanted("tier-a") {
        section("tier A", tier_a::run);
    }

    if wanted("matrix") {
        section("tiers B and C: the matrix", || matrix::run(&mut fixtures));
    }

    if wanted("crash") {
        section("tier B: the journal under a crash", || {
            crash::run(&fixtures)
        });
    }

    fixtures.cleanup();
    report::write_files();

    println!("the report is in {}", report::dir().display());

    if report::harness_failures() > 0 {
        std::process::exit(1);
    }
}
