//! The git the agent runs for itself, to look at a repository (not the model's own commands, which are `bash` and are
//! confined as it is). A repository can run code through its own `.git/config` the moment a git command inspects it
//! (`core.fsmonitor`, a hooks path, a filter, a pager), so every call here runs with:
//!
//! - an empty environment but `PATH`, so no variable of the agent (a key, a proxy, a `GIT_*` of the person's) reaches it
//!   and no `GIT_DIR` or `GIT_WORK_TREE` redirects it;
//! - the filesystem monitor off, the hooks path set to the null device, bare repositories explicit (a folder that merely
//!   looks like a repository is not taken for one), the pager and the credential helper empty, and no system or global
//!   configuration;
//! - lazy fetching off (`GIT_NO_LAZY_FETCH`), no optional locks and no terminal prompt.
//!
//! The agent asks git only for what plumbing commands answer without reading the working tree (`rev-parse`,
//! `symbolic-ref`), so a clean or smudge filter of the repository is never run either.

use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// How long one call may take.
const LIMIT: Duration = Duration::from_secs(2);

#[cfg(unix)]
const NULL_DEVICE: &str = "/dev/null";
#[cfg(not(unix))]
const NULL_DEVICE: &str = "NUL";

/// A `git` command with the settings above, run in `cwd`. Arguments are added by the caller after these.
pub fn hardened(cwd: &Path) -> Command {
    let mut command = Command::new("git");

    command
        .current_dir(crate::winpath::plain(cwd))
        .env_clear()
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", NULL_DEVICE)
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("LC_ALL", "C")
        .args([
            "--no-pager",
            "-c",
            "core.fsmonitor=false",
            "-c",
            &format!("core.hooksPath={NULL_DEVICE}"),
            "-c",
            "safe.bareRepository=explicit",
            "-c",
            "core.pager=cat",
            "-c",
            "credential.helper=",
        ])
        .stdin(Stdio::null())
        .stderr(Stdio::null());

    if let Some(path) = std::env::var_os("PATH") {
        command.env("PATH", path);
    }

    // Windows programs start badly without the names of their folders (the system's, the temp ones, the profile's): paths only,
    // never a credential.
    for name in crate::shell::WINDOWS_ENV {
        if let Some(value) = std::env::var_os(name) {
            command.env(name, value);
        }
    }

    command
}

/// What `git <args>` prints, for a call whose output is small; `None` when it fails or takes more than [`LIMIT`].
pub fn run(cwd: &Path, args: &[&str]) -> Option<String> {
    let mut child = hardened(cwd)
        .args(args)
        .stdout(Stdio::piped())
        .spawn()
        .ok()?;
    let mut stdout = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        crate::thread_hardening::this_thread();
        let mut text = String::new();
        let _ = (&mut stdout).take(64 * 1024).read_to_string(&mut text);

        text
    });
    let started = Instant::now();

    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let text = reader.join().ok()?;

                return status.success().then_some(text);
            }
            Ok(None) if started.elapsed() < LIMIT => std::thread::sleep(Duration::from_millis(10)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();

                return None;
            }
        }
    }
}

/// The checked-out branch's name, or `None` outside a repository, on a detached head or when git cannot answer.
pub fn branch(cwd: &Path) -> Option<String> {
    run(cwd, &["symbolic-ref", "--quiet", "--short", "HEAD"])
        .map(|name| name.trim().to_owned())
        .filter(|name| !name.is_empty())
}
