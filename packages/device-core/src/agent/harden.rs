//! The agent hardens itself at start, before it reads any key (rule 1 of the plan). Only [`harden`], which the binary's
//! `main` calls, does it: the agent that runs inside a test process never changes the test's own process.
//!
//! - Linux: the process is made non-dumpable (`prctl(PR_SET_DUMPABLE, 0)`), so `/proc/<pid>/environ`, `/proc/<pid>/mem`
//!   and `ptrace` are refused to its same-user children even when they are not sandboxed.
//! - macOS: a debugger attach is refused (`PT_DENY_ATTACH`).
//! - Both: the core-dump limit is zero, so a crash writes no memory to disk.
//! - Everywhere: the loader variables (`LD_*`, `DYLD_*`) are removed from its own environment, so nothing in it changes
//!   how the agent's own code is loaded or what its children inherit.
//! - Windows ([`super::winproc`]): the process joins a kill-on-close job with no breakaway (its tools die with it), its
//!   security descriptor refuses `PROCESS_VM_READ` and `PROCESS_QUERY_INFORMATION` to every same-user process, error
//!   reporting is kept quiet and heapless, and the ACP pipes are not inherited by a tool. A failure is reported and the
//!   agent goes on: the end of its standard input still ends it, and the desktop's `taskkill /T` is the backstop.

/// What [`harden`] could not do; the agent goes on, and `main` says so on standard error once the start is known to be a real
/// one (this function prints nothing: `--help` and a refusal leave standard error alone).
pub fn harden() -> Vec<String> {
    let mut failed = Vec::new();

    strip_loader_variables();

    #[cfg(unix)]
    keep_inherited_descriptors_to_itself();

    #[cfg(target_os = "linux")]
    // SAFETY: a plain syscall with integer arguments.
    if unsafe { libc::prctl(libc::PR_SET_DUMPABLE, 0, 0, 0, 0) } != 0 {
        failed.push("could not make the process non-dumpable".to_owned());
    }

    #[cfg(target_os = "macos")]
    // SAFETY: PT_DENY_ATTACH takes no address and no data.
    if unsafe { libc::ptrace(libc::PT_DENY_ATTACH, 0, std::ptr::null_mut(), 0) } != 0 {
        failed.push("could not refuse a debugger".to_owned());
    }

    #[cfg(unix)]
    {
        let none = libc::rlimit {
            rlim_cur: 0,
            rlim_max: 0,
        };

        // SAFETY: a plain syscall with a pointer to a local struct.
        if unsafe { libc::setrlimit(libc::RLIMIT_CORE, &none) } != 0 {
            failed.push("could not turn core dumps off".to_owned());
        }
    }

    #[cfg(windows)]
    {
        use super::winproc;

        // The order matters for the first two: the standard handles are made non-inheritable before any child can exist, so none
        // is ever given them, and the job comes before anything the agent starts, so all of it is in the job. The descriptor and
        // the crash settings do not depend on either.
        failed.extend(protection_failures([
            (
                winproc::keep_standard_handles_to_itself(),
                "keep its standard handles from its tools",
            ),
            (winproc::join_own_job(), "join its own job"),
            (
                winproc::restrict_own_process(),
                "restrict access to its process",
            ),
            (winproc::quiet_crashes(), "keep a crash report light"),
        ]));

        // Every thread of the process, now and, by `thread_hardening::this_thread`, each one it starts.
        crate::winsys::enable_thread_hardening();
    }

    #[cfg(not(any(unix, windows)))]
    failed.push(
        "this operating system has no protection of the agent's memory to switch on".to_owned(),
    );

    // A test poses a computer where hardening fails, to see when the agent says so (never in a build that ships).
    #[cfg(feature = "test-support")]
    if std::env::var_os("NEORE_AGENT_TEST_HARDEN_FAILURE").is_some() {
        failed.push("hardening failed (posed by a test)".to_owned());
    }

    failed
}

/// What to say about the protections that did not come up, one line each with the reason the system gave: only the steps that
/// failed, so a success says nothing.
#[cfg(any(windows, test))]
fn protection_failures<E: std::fmt::Display>(
    steps: impl IntoIterator<Item = (Result<(), E>, &'static str)>,
) -> Vec<String> {
    steps
        .into_iter()
        .filter_map(|(done, what)| {
            done.err()
                .map(|reason| format!("could not {what}: {reason}"))
        })
        .collect()
}

/// Marks every descriptor above the three standard ones that this process was started with close-on-exec, so no tool's command
/// (or anything else the agent starts) gets one. A parent may hold a pipe of its own open across the agent's start: where a
/// pipe cannot be made close-on-exec in one step (macOS), a program that starts a child at that moment passes it on. The
/// descriptors stay open and usable here. Called once, at start, before a thread exists; a descriptor the agent opens later is
/// its own and the standard library makes it close-on-exec.
#[cfg(unix)]
fn keep_inherited_descriptors_to_itself() {
    for fd in open_descriptors().into_iter().filter(|fd| *fd > 2) {
        // SAFETY: plain system calls on a descriptor number; one that is not open fails with EBADF and is skipped.
        unsafe {
            let flags = libc::fcntl(fd, libc::F_GETFD);

            if flags >= 0 && flags & libc::FD_CLOEXEC == 0 {
                libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC);
            }
        }
    }
}

/// The numbers of the open descriptors as the system lists them, so a high one is not missed. Where it lists none (no `/proc`
/// mounted), every number a parent is likely to have used.
#[cfg(unix)]
fn open_descriptors() -> Vec<libc::c_int> {
    let listed: Vec<libc::c_int> = std::fs::read_dir("/dev/fd")
        .map(|entries| {
            entries
                .flatten()
                .filter_map(|entry| entry.file_name().to_str()?.parse().ok())
                .collect()
        })
        .unwrap_or_default();

    if listed.is_empty() {
        (0..4096).collect()
    } else {
        listed
    }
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
    fn a_protection_that_failed_comes_back_in_the_list_with_its_reason_for_main_to_print_once() {
        let steps: [(Result<(), String>, &'static str); 3] = [
            (Ok(()), "join its own job"),
            (
                Err("access denied".into()),
                "restrict access to its process",
            ),
            (Err("code 5".into()), "keep a crash report light"),
        ];

        assert_eq!(
            protection_failures(steps),
            [
                "could not restrict access to its process: access denied",
                "could not keep a crash report light: code 5",
            ]
        );
        assert!(protection_failures([(Ok::<(), String>(()), "join its own job")]).is_empty());
    }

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
