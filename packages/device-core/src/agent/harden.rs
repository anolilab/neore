//! The agent hardens itself at start, before it reads any key (rule 1 of the plan). Only [`harden`], which the binary's
//! `main` calls, does it: the agent that runs inside a test process never changes the test's own process.
//!
//! - Linux: the process is made non-dumpable (`prctl(PR_SET_DUMPABLE, 0)`), so `/proc/<pid>/environ`, `/proc/<pid>/mem`
//!   and `ptrace` are refused to its same-user children even when they are not sandboxed.
//! - macOS: a debugger attach is refused (`PT_DENY_ATTACH`).
//! - Both: the core-dump limit is zero, so a crash writes no memory to disk.
//! - Everywhere: the loader variables (`LD_*`, `DYLD_*`) are removed from its own environment, so nothing in it changes
//!   how the agent's own code is loaded or what its children inherit.
//! - Windows has none of these protections to switch on; [`harden`] says so and the agent goes on (it is not offered
//!   there until its own slice decides what protects it).

/// What [`harden`] could not do; the agent goes on, and says so on standard error.
pub fn harden() -> Vec<&'static str> {
    let mut failed = Vec::new();

    strip_loader_variables();

    #[cfg(target_os = "linux")]
    // SAFETY: a plain syscall with integer arguments.
    if unsafe { libc::prctl(libc::PR_SET_DUMPABLE, 0, 0, 0, 0) } != 0 {
        failed.push("could not make the process non-dumpable");
    }

    #[cfg(target_os = "macos")]
    // SAFETY: PT_DENY_ATTACH takes no address and no data.
    if unsafe { libc::ptrace(libc::PT_DENY_ATTACH, 0, std::ptr::null_mut(), 0) } != 0 {
        failed.push("could not refuse a debugger");
    }

    #[cfg(unix)]
    {
        let none = libc::rlimit {
            rlim_cur: 0,
            rlim_max: 0,
        };

        // SAFETY: a plain syscall with a pointer to a local struct.
        if unsafe { libc::setrlimit(libc::RLIMIT_CORE, &none) } != 0 {
            failed.push("could not turn core dumps off");
        }
    }

    #[cfg(not(unix))]
    failed.push("this operating system has no protection of the agent's memory to switch on");

    // A test poses a computer where hardening fails, to see when the agent says so (never in a build that ships).
    #[cfg(feature = "test-support")]
    if std::env::var_os("NEORE_AGENT_TEST_HARDEN_FAILURE").is_some() {
        failed.push("hardening failed (posed by a test)");
    }

    failed
}

/// Removes every `LD_*` and `DYLD_*` variable from this process's environment. Called once, at start, before a thread
/// exists.
pub fn strip_loader_variables() {
    let names: Vec<_> = std::env::vars_os()
        .map(|(name, _)| name)
        .filter(|name| {
            let name = name.to_string_lossy();

            name.starts_with("LD_") || name.starts_with("DYLD_")
        })
        .collect();

    for name in names {
        std::env::remove_var(name);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loader_variables_are_removed_and_others_stay() {
        std::env::set_var("LD_NEORE_TEST", "1");
        std::env::set_var("DYLD_NEORE_TEST", "1");
        std::env::set_var("NEORE_KEEP_TEST", "1");
        strip_loader_variables();

        let names: Vec<String> = std::env::vars().map(|(name, _)| name).collect();

        assert!(
            !names
                .iter()
                .any(|name| name.starts_with("LD_") || name.starts_with("DYLD_")),
            "{names:?}"
        );
        assert!(names.contains(&"NEORE_KEEP_TEST".to_owned()));
    }
}
