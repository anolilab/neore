//! A user who cannot change `C:\Users`: a project in their home folder, in Tier B (an AppContainer).
//!
//! The hosted runners are elevated administrators, who can open every folder above a project up for the container, so these tests
//! **skip there** and say so; they are run by hand as a standard user (`docs/agents/windows-confinement.md`, "Measured on x64
//! clients" and "What was built"). Without the machine-wide entry the shell cannot enter the folder, and the person is told why
//! instead of being shown the system's "Access is denied"; with "Require sandbox" off the command runs without the sandbox and says
//! so first. With the entry (`neore-host windows-allow-home-folders`, made by an administrator) the same folder works in Tier B.

use std::path::{Path, PathBuf};

use device_core::sandbox::NetworkTier;
use device_core::shell::Dialect;
use device_core::winconfine::journal::Store;
use device_core::winconfine::machine_cli::is_elevated;
use device_core::winconfine::reach::{self, Fact};
use device_core::winconfine::{self, Disk, Recovery, Tier};

use crate::{policy, run, setup};

/// What the container is offered on `C:\Users`, the folder that holds every home folder.
fn users_fact() -> Fact {
    let users =
        winconfine::machine::users_folder().expect("the folder that holds the home folders");

    Disk.dacl(&users)
        .map_or(Fact::Unknown, |text| reach::fact_of(&text, None))
}

/// A folder the account makes under `parent` (its own home folder, or `Public`), removed when the test ends.
struct Project(PathBuf);

impl Project {
    fn new(parent: &Path, name: &str) -> Project {
        let folder = parent.join(format!("{name}-{}", std::process::id()));

        std::fs::create_dir_all(&folder).unwrap();

        Project(std::fs::canonicalize(&folder).unwrap())
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for Project {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn home() -> PathBuf {
    PathBuf::from(std::env::var_os("USERPROFILE").expect("USERPROFILE"))
}

/// The agent's start notice for a project folder, as the desktop would show it (Tier B forced).
fn start_notice(project: &Path) -> String {
    let done = Recovery {
        lines: Vec::new(),
        complete: true,
    };

    winconfine::notice(&done, &[project.to_path_buf()]).expect("a start notice on Windows")
}

/// The descriptors of the folders above a project, as text: nothing may differ after a run.
fn above(project: &Path) -> Vec<String> {
    project
        .ancestors()
        .skip(1)
        .map(|folder| {
            Disk.dacl(folder)
                .unwrap_or_else(|error| format!("<{error}>"))
        })
        .collect()
}

/// A standard user's project the sandbox cannot be given access to: refused in words with "Require sandbox" on, run without the
/// sandbox (and said so first) with it off, and no folder above it left changed. All of it is decided before the shell is started.
fn refused_then_runs_without_the_sandbox(parent: &Path, name: &str) {
    winconfine::force_tier(Some(Tier::AppContainer));

    let project = Project::new(parent, name);
    let policy = policy(&[project.path().to_path_buf()], NetworkTier::Off);
    let before = above(project.path());

    // "Require sandbox" on: refused, with the cause in words and the setting named, not the system's own error.
    let refused = run(
        Dialect::PowerShell,
        "'must not run'",
        project.path(),
        &policy,
        false,
    )
    .unwrap_err();

    eprintln!("REFUSED {refused}");

    // Said before the shell was started: it never was.
    assert!(
        !refused.contains("could not enter the working folder"),
        "{refused}"
    );

    // The cause: the account's own limit, or (where a policy expects the machine-wide entry) that entry missing.
    assert!(
        refused.contains("cannot make reachable for the sandbox")
            || refused.contains("machine-wide access entry"),
        "{refused}"
    );
    assert!(
        refused.contains("top of a drive") && refused.contains("administrator"),
        "{refused}"
    );
    assert!(refused.contains("Require sandbox"), "{refused}");
    assert!(
        !refused.contains("Access is denied") && !refused.contains("folders above"),
        "{refused}"
    );
    // The only path in it is the folder that was approved.
    assert!(
        refused.contains(&*project.path().to_string_lossy().replace(r"\\?\", "")),
        "{refused}"
    );

    // "Require sandbox" off: the command runs, without the sandbox, and its output says so first.
    let done = run(
        Dialect::PowerShell,
        "'ran: ' + (Get-Location).Path",
        project.path(),
        &policy,
        true,
    )
    .unwrap();

    eprintln!("FALLBACK {}", done.output);

    assert_eq!(done.exit_code, Some(0), "{}", done.output);
    assert!(
        done.output
            .starts_with("[This command ran WITHOUT a sandbox"),
        "{}",
        done.output
    );
    assert!(done.output.contains("ran: "), "{}", done.output);
    assert!(!done.output.contains("must not run"));

    // The start notice says the same, in the short form, when the folder is approved.
    let notice = start_notice(project.path());

    // And the add-folder step, which has no session and has not set the confinement up (the desktop's own process): the same cause.
    let added = winconfine::root_note(project.path()).expect("a note for the add-folder step");

    assert!(
        added.contains("top of a drive") && added.contains("cannot make reachable"),
        "{added}"
    );

    eprintln!("NOTICE {notice}");

    assert!(notice.contains("top of a drive"), "{notice}");
    assert!(
        notice.contains(&*project.path().to_string_lossy().replace(r"\\?\", "")),
        "{notice}"
    );

    winconfine::end_session();
    assert_eq!(
        above(project.path()),
        before,
        "a folder above the project was left changed"
    );
}

fn standard_user_without_the_entry() -> bool {
    let fits = !is_elevated() && users_fact() == Fact::Cannot;

    if !fits {
        eprintln!(
            "SKIPPED: this needs a standard user on a computer without the machine-wide entry (elevated: {}, C:\\Users offers: {:?})",
            is_elevated(),
            users_fact()
        );
    }

    fits
}

#[test]
fn a_project_in_a_home_folder_is_refused_in_words_and_runs_without_the_sandbox_when_the_setting_is_off(
) {
    let _serial = setup();

    if standard_user_without_the_entry() {
        refused_then_runs_without_the_sandbox(&home(), "neore-standard-user");
    }
}

#[test]
fn a_project_in_public_is_refused_and_falls_back_the_same_way() {
    let _serial = setup();

    // `C:\Users\Public` is the system's too: a standard user cannot give the container a way through it either.
    if standard_user_without_the_entry() {
        let public = PathBuf::from(std::env::var_os("PUBLIC").expect("PUBLIC"));

        refused_then_runs_without_the_sandbox(&public, "neore-standard-user-public");
    }
}

/// The shell's own failure to enter its folder is worded with the same cause, **and is final**: it is a number the confined command
/// can print too, so it never makes the host run the command again without the sandbox, whatever the setting says.
#[test]
fn a_shell_that_is_started_and_cannot_enter_its_folder_says_why_and_is_not_run_again() {
    let _serial = setup();

    if !standard_user_without_the_entry() {
        return;
    }

    winconfine::force_tier(Some(Tier::AppContainer));
    winconfine::force_no_preflight(true);

    let project = Project::new(&home(), "neore-standard-user-shell");
    let policy = policy(&[project.path().to_path_buf()], NetworkTier::Off);

    for fallback in [false, true] {
        let failed = run(
            Dialect::PowerShell,
            "'must not run'",
            project.path(),
            &policy,
            fallback,
        )
        .unwrap_err();

        eprintln!("SHELL FAILED (fallback allowed: {fallback}) {failed}");

        assert!(
            failed.contains("the shell could not enter the working folder, so the command was not run: the approved folder"),
            "{failed}"
        );
        assert!(
            failed.contains("top of a drive") && !failed.contains("Access is denied"),
            "{failed}"
        );
        assert!(!failed.contains("WITHOUT a sandbox"), "{failed}");
    }

    winconfine::force_no_preflight(false);
}

#[test]
fn with_the_machine_wide_entry_a_standard_users_home_folder_project_works_in_tier_b() {
    let _serial = setup();

    if is_elevated() || users_fact() != Fact::Reaches {
        eprintln!(
            "SKIPPED: this needs a standard user on a computer where an administrator ran `neore-host windows-allow-home-folders` (elevated: {}, C:\\Users offers: {:?})",
            is_elevated(),
            users_fact()
        );

        return;
    }

    winconfine::force_tier(Some(Tier::AppContainer));

    let project = Project::new(&home(), "neore-standard-user-entry");

    std::fs::write(project.path().join("note.txt"), "inside").unwrap();

    let policy = policy(&[project.path().to_path_buf()], NetworkTier::Off);
    let before = above(project.path());

    assert!(!start_notice(project.path()).contains("top of a drive"));
    assert_eq!(winconfine::root_note(project.path()), None);

    let done = run(
        Dialect::PowerShell,
        "Set-Location -LiteralPath (Get-Location).Path; (Get-ChildItem -Name) -join ','; Set-Content -Path made.txt -Value 'x'; Get-Content made.txt",
        project.path(),
        &policy,
        false,
    )
    .unwrap();

    eprintln!("WORKS {}", done.output);

    assert_eq!(done.exit_code, Some(0), "{}", done.output);
    assert!(done.output.contains("note.txt"), "{}", done.output);
    assert!(
        !done.output.contains("WITHOUT a sandbox"),
        "{}",
        done.output
    );
    assert!(project.path().join("made.txt").is_file());

    winconfine::end_session();
    assert_eq!(
        above(project.path()),
        before,
        "a folder above the project was left changed"
    );
}

/// An entry made **while the agent runs** is seen at its next command: the verdict is read from the descriptors each time, not kept
/// from the first. Needs an administrator in another window to run `neore-host windows-allow-home-folders` between the two commands, so
/// it runs only where `NEORE_TEST_WAIT_FOR_ENTRY` names the file it writes when it is waiting (the guest script does the rest).
#[test]
fn an_entry_made_while_the_agent_runs_is_seen_at_the_next_command() {
    let _serial = setup();
    let Some(marker) = std::env::var_os("NEORE_TEST_WAIT_FOR_ENTRY").map(PathBuf::from) else {
        eprintln!("SKIPPED: NEORE_TEST_WAIT_FOR_ENTRY is not set (this one needs a second window)");

        return;
    };

    if !standard_user_without_the_entry() {
        return;
    }

    winconfine::force_tier(Some(Tier::AppContainer));

    let project = Project::new(&home(), "neore-standard-user-live");
    let policy = policy(&[project.path().to_path_buf()], NetworkTier::Off);
    let line = "'live: ' + (Get-ChildItem -Name | Measure-Object).Count";

    let refused = run(Dialect::PowerShell, line, project.path(), &policy, false).unwrap_err();

    eprintln!("FIRST {refused}");
    assert!(
        refused.contains("cannot make reachable for the sandbox"),
        "{refused}"
    );

    // Waiting: the other window grants now, and this one looks again (bounded).
    std::fs::write(&marker, "waiting").unwrap();

    let until = std::time::Instant::now() + std::time::Duration::from_secs(180);

    while users_fact() != Fact::Reaches {
        assert!(
            std::time::Instant::now() < until,
            "no entry appeared within 180 s"
        );
        std::thread::sleep(std::time::Duration::from_millis(500));
    }

    // Same agent, same session, no restart: the next command is judged from what is on the folders now.
    let done = run(Dialect::PowerShell, line, project.path(), &policy, false).unwrap();

    eprintln!("SECOND {}", done.output);
    assert_eq!(done.exit_code, Some(0), "{}", done.output);
    assert!(done.output.contains("live: "), "{}", done.output);
    assert!(
        !done.output.contains("WITHOUT a sandbox"),
        "{}",
        done.output
    );

    // And once the entry is taken out again, the same folder is refused again.
    std::fs::write(&marker, "remove").unwrap();

    while users_fact() == Fact::Reaches {
        assert!(
            std::time::Instant::now() < until,
            "the entry stayed for 180 s"
        );
        std::thread::sleep(std::time::Duration::from_millis(500));
    }

    let refused_again = run(Dialect::PowerShell, line, project.path(), &policy, false).unwrap_err();

    assert!(
        refused_again.contains("cannot make reachable for the sandbox"),
        "{refused_again}"
    );

    winconfine::end_session();
}
