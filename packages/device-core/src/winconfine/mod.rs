//! Confinement of the first-party agent's tools on Windows (plan 046, S1w-b). Chosen by a measured spike, built from its numbers.
//!
//! **What it promises.** A tool's process may change files only in the approved folders (and its own private temp folder), read
//! the approved folders and the system and not the person's home, reach no network unless the person's setting allows it, and
//! cannot open the agent or another of the person's processes. It ends with its tree (the run's job). Where that cannot be had,
//! the tools refuse, as they do on every platform with no sandbox, unless the person turned "Require sandbox" off.
//!
//! **The tiers**, tried in this order by [`decide`] and never assumed:
//!
//! - **Tier A, the operating system's process container** (Windows 11 24H2 and later with the update that adds it; `processmodel.dll`
//!   and four exports, probed): the tool is started with `PROC_THREAD_ATTRIBUTE_SECURITY_ENVIRONMENT`, from a specification
//!   ([`spec`]) that lists the approved folders (read and write), read-only folders, a **deny list** and the network. It changes no
//!   permission on the person's disk, needs no elevation, and costs about 58 ms per start. Its file rule is made of paths, so a
//!   file inside an approved folder that is another name for an outside file would be open: the deny list is made by a walk of
//!   the approved folders before **each** command ([`tree`]), with a bound.
//! - **Tier B, an AppContainer** (a registered profile made for the session): the approved folders are granted to the profile by a
//!   walk with a journal of every object's original descriptor ([`journal`]), so a crash leaves nothing granted and the next start
//!   undoes what a crash left. One session holds it at a time on a computer (a second agent is refused Tier B, not
//!   given a grant that the first one's end would undo).
//! - **Neither** (Tier C, a job object or a restricted token, is never used: the spike measured that they confine nothing, or
//!   only some writes): the tools refuse.
//!
//! The command is started by `neore-host confine-run <launch file>` (`launch.rs`), a small process of its own that creates the
//! container or the AppContainer start, runs the program in it under a job, waits and exits with its code: the standard library
//! cannot start a process with the container's attribute, and a failure of the container's calls costs one command, not the
//! agent. **The pure parts** (specification, decision, walk, journal, descriptor text) have no Windows API and are tested on every
//! platform; `win.rs` is the Windows arm.

pub mod ancestors;
pub mod cmdline;
pub mod dacl;
pub mod journal;
mod jsonfile;
pub mod machine;
pub mod nul_access;
pub mod reach;
pub mod spec;
pub mod tree;

#[cfg(windows)]
mod launch;
#[cfg(windows)]
pub mod launcher;
#[cfg(windows)]
pub mod machine_cli;
#[cfg(windows)]
pub mod nul_cli;
#[cfg(windows)]
mod session;
#[cfg(windows)]
pub(crate) mod win;
#[cfg(all(windows, any(test, feature = "test-support")))]
#[doc(hidden)]
pub use win::{Disk, NulDevice};

use std::path::{Path, PathBuf};

/// Which mechanism confines the agent's tools.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tier {
    /// The operating system's process container.
    Container,
    /// An AppContainer with a profile of the session.
    AppContainer,
    /// Neither: the tools refuse.
    Refused,
}

/// The choice, and why, in words the agent's start notice and the desktop's "check version" show.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Decision {
    pub tier: Tier,
    pub reason: String,
}

impl Decision {
    /// One line for a person: whether Windows confinement is on, which mechanism, and why.
    pub fn summary(&self) -> String {
        match self.tier {
            Tier::Container => format!(
                "Windows confinement is on: Tier A, the operating system's process container ({}).",
                self.reason
            ),
            Tier::AppContainer => format!(
                "Windows confinement is on: Tier B, an AppContainer profile with the approved folders granted for the session ({}).",
                self.reason
            ),
            Tier::Refused => format!(
                "Windows confinement is OFF: commands are refused unless \"Require sandbox\" is turned off ({}).",
                self.reason
            ),
        }
    }
}

/// What the machine said when the process container was asked about, as plain data: [`decide`] reads nothing else.
#[derive(Clone, Debug)]
pub struct ContainerProbe {
    /// `processmodel.dll` loaded from the system folder and its four exports are there.
    pub library: Result<(), String>,
    /// The build number and the update revision (`UBR`) of this Windows.
    pub build: Result<Build, String>,
    /// What `QueryProcessSecurityEnvironmentSupport` reports.
    pub support: Result<u64, String>,
    /// The highest minor version of specification 1, `IsProcessSecurityEnvironmentVersionSupported(1)`.
    pub minor: Result<u16, String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Build {
    pub number: u32,
    pub revision: u32,
}

/// Bit 0 of the support flags: the file deny list, which closes the hard-link hole. Without it the container is not used.
pub const SUPPORT_FILE_DENY: u64 = 0x1;

/// The update revision of each Windows 11 build that adds the container's file and process policy (24H2 and 25H2 `.9278`).
/// A build not in the table is not assumed to have it.
pub fn required_revision(build: u32) -> Option<u32> {
    match build {
        26100 | 26200 => Some(9278),
        26300 => Some(9550),
        28000 => Some(2804),
        _ => None,
    }
}

/// The choice from what was probed. The container is used only when every question is answered yes; the AppContainer is the
/// fallback where the machine can name one; where neither works the tools refuse. The text says which question failed first.
pub fn decide(container: &ContainerProbe, appcontainer: &Result<(), String>) -> Decision {
    let why_not = container_problem(container);

    match (why_not, appcontainer) {
        (None, _) => {
            let build = container.build.as_ref().ok();
            let minor = container.minor.as_ref().copied().unwrap_or(0);

            Decision {
                tier: Tier::Container,
                reason: format!(
                    "build {}, specification 1.{minor}",
                    build.map_or("unknown".to_owned(), |build| format!("{}.{}", build.number, build.revision)),
                ),
            }
        }
        (Some(problem), Ok(())) => Decision {
            tier: Tier::AppContainer,
            reason: format!("the process container is not available: {problem}"),
        },
        (Some(problem), Err(app)) => Decision {
            tier: Tier::Refused,
            reason: format!("the process container is not available ({problem}) and no AppContainer can be made ({app})"),
        },
    }
}

/// Why the process container cannot be used, or `None`.
fn container_problem(probe: &ContainerProbe) -> Option<String> {
    if let Err(error) = &probe.library {
        return Some(error.clone());
    }

    let build = match &probe.build {
        Ok(build) => build,
        Err(error) => return Some(error.clone()),
    };

    match required_revision(build.number) {
        None => {
            return Some(format!(
                "Windows build {} is not one that has it",
                build.number
            ))
        }
        Some(needed) if build.revision < needed => {
            return Some(format!(
                "Windows build {}.{} lacks the update that adds it (needs {}.{needed} or later)",
                build.number, build.revision, build.number
            ))
        }
        Some(_) => {}
    }

    match &probe.support {
        Err(error) => return Some(error.clone()),
        Ok(flags) if flags & SUPPORT_FILE_DENY == 0 => {
            return Some("it cannot deny single files, which the hard-link check needs".into())
        }
        Ok(_) => {}
    }

    probe.minor.as_ref().err().cloned()
}

/// Where the confinement keeps what it must remember, and the program that launches a command in it. Set once by the agent's
/// start; a caller that never sets it has no confinement ([`decision`] says why).
#[derive(Clone, Debug)]
pub struct Config {
    /// `neore-host`'s own path: the launcher is a subcommand of it (`current_exe` is no good in a test binary or in the addon).
    pub launcher: PathBuf,
    /// The app's data folder: the journal and the session's lock live in `confine` under it, never under an approved folder.
    pub data_dir: PathBuf,
}

static CONFIG: std::sync::OnceLock<Config> = std::sync::OnceLock::new();

/// Sets the configuration, once. A second call changes nothing and says so.
pub fn configure(config: Config) -> bool {
    CONFIG.set(config).is_ok()
}

#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn config() -> Result<&'static Config, String> {
    CONFIG
        .get()
        .ok_or_else(|| "Windows confinement was not set up by this program".to_owned())
}

/// The decision for this machine, probed once. Off Windows there is nothing to decide.
pub fn decision() -> &'static Decision {
    static DECISION: std::sync::OnceLock<Decision> = std::sync::OnceLock::new();

    DECISION.get_or_init(|| {
        #[cfg(windows)]
        {
            // Both tiers start a command through the launcher (this program) and Tier B keeps its journal in the data folder:
            // a program that did not say where they are has no confinement, and says so.
            match config() {
                Ok(_) => decide(&win::probe_container(), &win::probe_appcontainer()),
                Err(error) => Decision {
                    tier: Tier::Refused,
                    reason: error,
                },
            }
        }
        #[cfg(not(windows))]
        {
            Decision {
                tier: Tier::Refused,
                reason: "this is not Windows".into(),
            }
        }
    })
}

/// A tier a test asks for, over the decision (so Tier B can be exercised on a machine that has Tier A, and the refusal on one
/// that has neither). Behind the same feature as the other test-only choices; no shipped build has it.
#[cfg(any(test, feature = "test-support"))]
static FORCED: std::sync::Mutex<Option<Tier>> = std::sync::Mutex::new(None);

/// Makes [`tier`] answer `tier` (`None`: the decision again). For tests.
#[cfg(any(test, feature = "test-support"))]
#[doc(hidden)]
pub fn force_tier(tier: Option<Tier>) {
    *FORCED
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner) = tier;
}

/// The tier in force now: the decision's.
pub fn tier() -> Tier {
    #[cfg(any(test, feature = "test-support"))]
    if let Some(forced) = *FORCED
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
    {
        return forced;
    }

    decision().tier
}

/// What the agent says about its confinement at start (to its log, and in its answer to the desktop's handshake): the decision on
/// Windows, where Tier B cannot be had because a crashed session's changes are still on the person's folders, that too, and, for the
/// approved `roots`, which of them the sandbox cannot reach and why. Nothing elsewhere.
///
/// The desktop keeps the first 600 characters of it. The decision's summary is up to about 260, so the note about a folder is the short
/// form (`reach::notice`), and it is left out while a recovery is incomplete (every command is refused then, which is the thing to say).
pub fn notice(recovery: &Recovery, roots: &[PathBuf]) -> Option<String> {
    cfg!(windows).then(|| {
        let decision = decision_in_force();
        let note = (decision.tier == Tier::AppContainer && recovery.complete)
            .then(|| roots_note(roots))
            .flatten();

        notice_for(&decision, recovery, note)
    })
}

fn decision_in_force() -> Decision {
    Decision {
        tier: tier(),
        reason: decision().reason.clone(),
    }
}

/// [`notice`] for a decision, a recovery and what is wrong with the approved folders.
fn notice_for(decision: &Decision, recovery: &Recovery, note: Option<String>) -> String {
    let summary = decision.summary();

    if decision.tier == Tier::AppContainer && !recovery.complete {
        return format!(
            "{summary} But a crashed session's changes to your folders could not all be undone, so commands are refused until a later start does."
        );
    }

    match note {
        Some(note) => format!("{summary} {note}."),
        None => summary,
    }
}

/// What is wrong with the approved `roots` before any command runs, when something is: the first folder the sandbox cannot reach. Reads
/// descriptors and opens folders for `WRITE_DAC`; changes nothing.
fn roots_note(roots: &[PathBuf]) -> Option<String> {
    #[cfg(windows)]
    return session::roots_note(roots);

    #[cfg(not(windows))]
    {
        let _ = roots;

        None
    }
}

/// What the add-folder step tells the person about `root`: that the sandbox cannot reach it and what to do, or `None`. Windows, and
/// only where the tools would run in Tier B (the process container needs no access to the folders above); decided from the machine
/// directly, since the process that adds a folder (the desktop) has not set the confinement up. The folder is added all the same.
pub fn root_note(root: &Path) -> Option<String> {
    #[cfg(windows)]
    if decide(&win::probe_container(), &win::probe_appcontainer()).tier == Tier::AppContainer {
        return session::root_note(root, &[root.to_path_buf()]);
    }

    let _ = root;

    None
}

/// Whether tools may be sandboxed now, as the sandbox module's `Support` reads it.
pub fn support() -> crate::sandbox::Support {
    match tier() {
        Tier::Container => crate::sandbox::Support::Available("Windows process container".into()),
        Tier::AppContainer => crate::sandbox::Support::Available("Windows AppContainer".into()),
        Tier::Refused => crate::sandbox::Support::Unavailable(format!(
            "{} ({})",
            crate::sandbox::NO_SANDBOX,
            decision().reason
        )),
    }
}

/// What a recovery did: lines saying so (empty when there was nothing to do), and whether it is **complete**. An incomplete one
/// leaves the person's folders carrying an entry nobody has taken out, so Tier B refuses every command until a later start does.
#[derive(Debug, PartialEq, Eq)]
pub struct Recovery {
    pub lines: Vec<String>,
    pub complete: bool,
}

/// Undoes what a session that crashed left (Tier B's grant, profile and temp folder). Called by the agent at start, before any
/// tool runs; it needs the configuration.
#[cfg(windows)]
pub fn recover() -> Recovery {
    session::recover_at_start()
}

#[cfg(not(windows))]
pub fn recover() -> Recovery {
    Recovery {
        lines: Vec::new(),
        complete: true,
    }
}

/// Ends this process's Tier B session: restores the folders, deletes the profile and releases the lock. A no-op where there is
/// none. Called when the agent ends and again by its stop path; safe to call twice.
pub fn end_session() {
    #[cfg(windows)]
    session::end();
}

/// A command started through the launcher: the program to run (`neore-host`), its arguments, and what to keep until it ends.
#[cfg(windows)]
pub(crate) struct Wrapped {
    pub launcher: PathBuf,
    pub args: Vec<std::ffi::OsString>,
    /// The launch file's folder, removed with the run.
    #[allow(dead_code)]
    pub files: crate::shell::TempDir,
}

/// The private folder a run's own temp folder is made in: where Tier B granted the session's identity, else the system's.
#[cfg(windows)]
pub(crate) fn temp_base(policy: &crate::sandbox::Policy) -> Result<Option<PathBuf>, String> {
    // Before anything is granted: an approved folder that holds the data folder is refused whole.
    launch::launch_folder(policy)?;

    match tier() {
        Tier::AppContainer => session::temp_base(policy).map(Some),
        Tier::Container => Ok(None),
        Tier::Refused => Err(decision().summary()),
    }
}

/// Wraps `target` (the program, arguments, environment and the policy's folders) for the launcher. `cwd` is the run's folder.
#[cfg(windows)]
pub(crate) fn wrap(
    target: &std::process::Command,
    policy: &crate::sandbox::Policy,
    cwd: &Path,
) -> Result<Wrapped, String> {
    launch::wrap(target, policy, cwd)
}

/// The note of a shell that started and could not enter `cwd`, finished. Tier B knows the cause when the folders above the approved
/// folder explain it (the same judgement that refuses the command before it starts), and says it in words for the person; where they
/// do not explain it, the shell's own note stands, with what the session did for those folders.
#[cfg(windows)]
pub fn entering_note(note: String, cwd: &Path) -> String {
    match session::entry_problem(cwd) {
        Some(cause) => {
            format!(
                "the shell could not enter the working folder, so the command was not run: {cause}"
            )
        }
        None => match session::above_report() {
            Some(report) => format!("{note} [{report}]"),
            None => note,
        },
    }
}

/// Whether the shell is refused a folder out of reach before it starts. Always, except where a test turned it off to see what the host
/// does when the shell is started and cannot enter its folder.
#[cfg(windows)]
fn preflight() -> bool {
    #[cfg(any(test, feature = "test-support"))]
    return !NO_PREFLIGHT.load(std::sync::atomic::Ordering::SeqCst);

    #[cfg(not(any(test, feature = "test-support")))]
    true
}

#[cfg(all(windows, any(test, feature = "test-support")))]
static NO_PREFLIGHT: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Starts the shell even for a folder known to be out of reach (`true`), or goes back to refusing it first (`false`). For tests.
#[cfg(all(windows, any(test, feature = "test-support")))]
#[doc(hidden)]
pub fn force_no_preflight(off: bool) {
    NO_PREFLIGHT.store(off, std::sync::atomic::Ordering::SeqCst);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn good() -> ContainerProbe {
        ContainerProbe {
            library: Ok(()),
            build: Ok(Build {
                number: 26200,
                revision: 10251,
            }),
            support: Ok(0x1F),
            minor: Ok(2),
        }
    }

    fn app(ok: bool) -> Result<(), String> {
        if ok {
            Ok(())
        } else {
            Err("no profile".into())
        }
    }

    #[test]
    fn a_machine_with_everything_gets_the_container_and_the_reason_names_the_build() {
        let decision = decide(&good(), &app(true));

        assert_eq!(decision.tier, Tier::Container);
        assert_eq!(decision.reason, "build 26200.10251, specification 1.2");
        assert!(decision.summary().contains("Tier A"));
    }

    #[test]
    fn a_missing_library_falls_back_to_the_appcontainer_and_says_why() {
        let probe = ContainerProbe {
            library: Err("processmodel.dll did not load: 126 (module not found)".into()),
            support: Err("unavailable".into()),
            minor: Err("unavailable".into()),
            ..good()
        };
        let decision = decide(&probe, &app(true));

        assert_eq!(decision.tier, Tier::AppContainer);
        assert!(
            decision.reason.contains("processmodel.dll did not load"),
            "{}",
            decision.reason
        );
        assert!(decision.summary().contains("Tier B"));
    }

    #[test]
    fn a_build_older_than_its_update_is_not_assumed_to_have_the_container() {
        for (number, revision, usable) in [
            (26100, 9277, false),
            (26100, 9278, true),
            (26200, 9277, false),
            (26200, 10000, true),
            (26300, 9549, false),
            (26300, 9550, true),
            (28000, 2803, false),
            (28000, 2804, true),
            // A build the table does not know is not assumed.
            (22631, 9999, false),
            (26400, 9999, false),
        ] {
            let probe = ContainerProbe {
                build: Ok(Build { number, revision }),
                ..good()
            };

            assert_eq!(
                decide(&probe, &app(true)).tier == Tier::Container,
                usable,
                "{number}.{revision}"
            );
        }
    }

    #[test]
    fn a_container_that_cannot_deny_single_files_is_not_used_because_the_hard_link_check_needs_it()
    {
        let probe = ContainerProbe {
            support: Ok(0x1E),
            ..good()
        };
        let decision = decide(&probe, &app(true));

        assert_eq!(decision.tier, Tier::AppContainer);
        assert!(
            decision.reason.contains("deny single files"),
            "{}",
            decision.reason
        );
    }

    #[test]
    fn every_question_that_fails_keeps_the_container_off() {
        for probe in [
            ContainerProbe {
                library: Err("x".into()),
                ..good()
            },
            ContainerProbe {
                build: Err("no build".into()),
                ..good()
            },
            ContainerProbe {
                support: Err("no support".into()),
                ..good()
            },
            ContainerProbe {
                minor: Err("no version".into()),
                ..good()
            },
        ] {
            assert_ne!(
                decide(&probe, &app(true)).tier,
                Tier::Container,
                "{probe:?}"
            );
        }
    }

    #[test]
    fn where_neither_works_the_tools_are_refused_with_both_reasons_and_the_notice_says_off() {
        let probe = ContainerProbe {
            library: Err("no library".into()),
            ..good()
        };
        let decision = decide(&probe, &app(false));

        assert_eq!(decision.tier, Tier::Refused);
        assert!(decision.reason.contains("no library") && decision.reason.contains("no profile"));
        assert!(decision.summary().starts_with("Windows confinement is OFF"));
        assert!(decision.summary().contains("Require sandbox"));
    }

    #[test]
    fn the_container_is_preferred_over_the_appcontainer_whenever_both_work() {
        assert_eq!(decide(&good(), &app(true)).tier, Tier::Container);
        assert_eq!(decide(&good(), &app(false)).tier, Tier::Container);
    }

    #[cfg(not(windows))]
    #[test]
    fn off_windows_there_is_no_confinement_and_nothing_to_say() {
        assert_eq!(decision().tier, Tier::Refused);
        assert_eq!(notice(&recover(), &[]), None);
        assert!(recover().lines.is_empty() && recover().complete);
        end_session();
    }

    #[test]
    fn the_notice_says_so_when_tier_b_is_on_but_a_crash_is_still_on_the_folders() {
        let b = decide(
            &ContainerProbe {
                library: Err("no library".into()),
                ..good()
            },
            &app(true),
        );
        let done = Recovery {
            lines: Vec::new(),
            complete: true,
        };
        let stuck = Recovery {
            lines: vec!["one object failed".into()],
            complete: false,
        };

        assert_eq!(notice_for(&b, &done, None), b.summary());
        assert!(notice_for(&b, &stuck, None).contains("could not all be undone"));
        // Tier A does not keep a journal, so a stuck one is not its business.
        let a = decide(&good(), &app(true));

        assert_eq!(notice_for(&a, &stuck, None), a.summary());
    }

    #[test]
    fn the_whole_start_notice_fits_the_600_characters_the_desktop_keeps_with_the_advice_at_its_end()
    {
        use super::reach::{notice as folder_note, Cause, Reach};

        // The longest summary there is (Tier B, because the library did not load, with the system's own words), a folder of 100
        // characters, and each cause.
        let longest = decide(
            &ContainerProbe {
                library: Err("processmodel.dll did not load: 126 (The specified module could not be found. (os error 126))".into()),
                ..good()
            },
            &app(true),
        );
        let folder = format!(r"C:\Users\{}", "x".repeat(91));
        let done = Recovery {
            lines: Vec::new(),
            complete: true,
        };

        assert_eq!(folder.len(), 100);

        for cause in [Cause::Ancestor, Cause::MachineGrantMissing] {
            let note = folder_note(&folder, Reach::Blocked(cause));
            let composed = notice_for(&longest, &done, note.clone());

            assert!(
                composed.len() <= 600,
                "{} characters: {composed}",
                composed.len()
            );
            assert!(composed.starts_with(&longest.summary()), "{composed}");
            assert!(
                composed.ends_with(&format!("{}.", note.unwrap())),
                "{composed}"
            );
        }

        // An incomplete recovery says its own sentence and no more: every command is refused, which is what matters then.
        let stuck = Recovery {
            lines: vec!["one object failed".into()],
            complete: false,
        };
        let composed = notice_for(
            &longest,
            &stuck,
            folder_note(&folder, Reach::Blocked(Cause::Ancestor)),
        );

        assert!(
            composed.len() <= 600 && composed.contains("could not all be undone"),
            "{} characters: {composed}",
            composed.len()
        );
        assert!(!composed.contains(&folder), "{composed}");
    }
}
