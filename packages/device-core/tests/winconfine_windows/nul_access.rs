//! The NUL entry (`neore-host windows-allow-nul`, `windows-deny-nul`, `windows-nul-status`), run for real against this machine's `NUL`
//! device. They need an elevated administrator (both hosted runners are one, and are thrown away after the run); a run as a standard
//! user checks only that the commands refuse and change nothing, and that the status can be read. A machine that has the entry already
//! (a managed computer where an administrator ran the step) is left alone: those tests skip there, so they never remove a real one.
//!
//! The boot task and the copy of the program (`--persist`) are made only by a test that is switched on (`NEORE_NUL_TASK_TEST=1`), on the
//! guests: an endpoint product reported them as persistence (`docs/agents/windows-confinement-measurements.md`, "The NUL step").

use std::path::PathBuf;
use std::process::{Command, Output};

use device_core::powershell::{self, GitInSandbox};
use device_core::sandbox::NetworkTier;
use device_core::shell::Dialect;
use device_core::winconfine::machine_cli::{is_elevated, EXIT_NOT_ELEVATED, EXIT_OK, EXIT_USAGE};
use device_core::winconfine::nul_access::{self, Device};
use device_core::winconfine::nul_cli::EXIT_FOREIGN;
use device_core::winconfine::{self, NulDevice, Tier};

use crate::fixture::Fixture;
use crate::{policy, say, setup};

fn host(arguments: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_neore-host"))
        .args(arguments)
        .output()
        .unwrap()
}

fn text(output: &Output) -> String {
    format!(
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    )
}

fn data() -> PathBuf {
    PathBuf::from(std::env::var_os("ProgramData").unwrap()).join("Neore")
}

fn task_exists() -> bool {
    Command::new("schtasks.exe")
        .args(["/Query", "/TN", nul_access::TASK_NAME])
        .output()
        .unwrap()
        .status
        .success()
}

/// Takes the step out whatever a test did, so a failed assertion does not leave the runner changed.
struct Cleanup;

impl Drop for Cleanup {
    fn drop(&mut self) {
        let _ = host(&["windows-deny-nul"]);
    }
}

/// What a confined command (the Tier B shape) makes of `NUL`: the redirect's own words and its exit code. The code is read after the
/// command, in PowerShell: `cmd` expands `%errorlevel%` when it reads the line, so a refused redirect would still print `rc=0`.
fn redirect_to_nul() -> String {
    winconfine::force_tier(Some(Tier::AppContainer));

    let fixture = Fixture::new("confine-nul");
    let policy = policy(&fixture.roots(), NetworkTier::Off);
    let output = say(
        Dialect::PowerShell,
        r#"cmd /c "echo hi > nul" 2>&1; 'rc=' + $LASTEXITCODE"#,
        &fixture.proj,
        &policy,
    );

    winconfine::end_session();

    output
}

/// Whether the redirect above went through: the exit code is 0 and `cmd` did not say it was denied.
fn opened(output: &str) -> bool {
    output.contains("rc=0") && !output.contains("denied")
}

/// What the agent's shell tool would say about git in Tier B now (what the toolkit reads when it is built).
fn git_text() -> GitInSandbox {
    winconfine::force_tier(Some(Tier::AppContainer));

    let state = powershell::git_in_sandbox();

    winconfine::force_tier(None);

    state
}

#[test]
fn a_stray_argument_is_refused_and_nothing_is_looked_at() {
    let _serial = setup();

    for arguments in [
        &["windows-allow-nul", "extra"][..],
        &["windows-allow-nul", "--reapply", "extra"],
        &["windows-allow-nul", "--persist", "--reapply"],
        &["windows-deny-nul", "--reapply"],
        &["windows-deny-nul", "--persist"],
        &["windows-nul-status", "extra"],
    ] {
        let output = host(arguments);

        assert_eq!(output.status.code(), Some(EXIT_USAGE), "{}", text(&output));
        assert!(text(&output).contains("usage"), "{}", text(&output));
    }
}

#[test]
fn without_elevation_the_two_changing_commands_refuse_and_change_nothing() {
    let _serial = setup();

    if is_elevated() {
        eprintln!("SKIPPED: this account is an elevated administrator");

        return;
    }

    let before = NulDevice.dacl().unwrap();

    for arguments in [
        &["windows-allow-nul"][..],
        &["windows-allow-nul", "--persist"],
        &["windows-allow-nul", "--reapply"],
        &["windows-deny-nul"],
    ] {
        let output = host(arguments);

        assert_eq!(
            output.status.code(),
            Some(EXIT_NOT_ELEVATED),
            "{}",
            text(&output)
        );
        assert!(text(&output).contains("administrator"), "{}", text(&output));
        assert!(
            text(&output).contains("Nothing was changed"),
            "{}",
            text(&output)
        );
    }

    assert_eq!(NulDevice.dacl().unwrap(), before);
}

#[test]
fn the_status_reads_the_entry_without_an_administrator_and_changes_nothing() {
    let _serial = setup();

    let before = NulDevice.dacl().unwrap();
    let output = host(&["windows-nul-status"]);
    let said = text(&output);
    let line = |start: &str| {
        said.lines()
            .find(|line| line.starts_with(start))
            .unwrap_or_else(|| panic!("no `{start}` line in:\n{said}"))
            .to_owned()
    };

    // 1 only when the policy expects the entry and it is missing; a test machine has no policy.
    assert_eq!(output.status.code(), Some(EXIT_OK), "{said}");

    // The device's own line says what the device holds, and not what another line says.
    let entry = line("NUL device entry");

    assert!(
        entry.ends_with(if nul_access::in_place(&NulDevice) {
            ": present"
        } else {
            ": absent"
        }),
        "{entry}"
    );
    assert!(line("Scheduled task").contains(": "), "{said}");
    assert!(line("Record of the entry").contains(": "), "{said}");
    assert_eq!(NulDevice.dacl().unwrap(), before);

    // The device's list as the system gives it is a plain list: the text the commands edit has no label or owner.
    assert!(
        before.starts_with("D:") && !before.contains("S:"),
        "{before}"
    );
}

/// The entry on the real `NUL` device, through the library (`nul_access::allow` and `nul_access::deny` on `NulDevice`), with no task and
/// no copy of the program: what a confined shell makes of `NUL` before, with and after it, what the agent's tool would say, and that the
/// removal gives the list back as text. A hosted runner runs it (it is thrown away after the run, and the `Restore` takes the entry out
/// if an assertion fails).
#[test]
fn the_entry_on_the_real_device_lets_the_confined_shell_open_nul_and_the_removal_restores_the_list_exactly(
) {
    let _serial = setup();

    if !is_elevated() {
        eprintln!("SKIPPED: this account is not an elevated administrator");

        return;
    }

    let before = NulDevice.dacl().unwrap();

    if nul_access::in_place(&NulDevice) {
        eprintln!("SKIPPED: this machine has an entry on the NUL device already (not this test's to remove)");

        return;
    }

    let folder = std::env::temp_dir().join(format!("neore-nul-record-{}", std::process::id()));
    let record = nul_access::record_path(&folder);

    std::fs::create_dir_all(&folder).unwrap();

    struct Restore<'a>(&'a std::path::Path);

    impl Drop for Restore<'_> {
        fn drop(&mut self) {
            let _ = nul_access::deny(&NulDevice, &self.0.join(nul_access::RECORD_FILE));
            let _ = std::fs::remove_dir_all(self.0);
        }
    }

    let _restore = Restore(&folder);

    // The control: without the entry the redirect is refused (measured on the two clients), and git is said not to run.
    let refused = redirect_to_nul();

    eprintln!("BEFORE {}", refused.trim());
    assert!(
        !opened(&refused),
        "a confined shell opens NUL without the entry here: {refused}"
    );
    assert_eq!(git_text(), GitInSandbox::DoesNotRun);

    assert_eq!(
        nul_access::allow(&NulDevice, &record).unwrap(),
        nul_access::Allowed::Added
    );

    let during = NulDevice.dacl().unwrap();

    assert!(
        during.contains("0x1201bf") && nul_access::in_place(&NulDevice) && during != before,
        "{during}"
    );

    let with = redirect_to_nul();

    assert!(
        opened(&with),
        "a confined shell cannot open NUL with the entry: {with}"
    );
    // What the agent's tool says follows the device: git runs only where the entry is.
    assert_eq!(git_text(), GitInSandbox::Runs);
    assert_eq!(
        nul_access::allow(&NulDevice, &record).unwrap(),
        nul_access::Allowed::AlreadyThere
    );
    assert_eq!(NulDevice.dacl().unwrap(), during);

    // What a restart does to the device, made by hand, and what the task's command does about it.
    let wanted =
        winconfine::dacl::without_exact(&during, &["AC", "S-1-15-2-1"], nul_access::RIGHTS)
            .unwrap();

    NulDevice.replace(&during, &wanted).unwrap();
    assert!(!nul_access::in_place(&NulDevice));
    assert_eq!(
        nul_access::reapply(&NulDevice, &record).unwrap(),
        nul_access::Reapplied::Added
    );
    assert_eq!(NulDevice.dacl().unwrap(), during);

    assert_eq!(
        nul_access::deny(&NulDevice, &record).unwrap(),
        nul_access::Denied::Restored
    );
    assert_eq!(NulDevice.dacl().unwrap(), before);
    assert_eq!(git_text(), GitInSandbox::DoesNotRun);
    assert!(!record.exists(), "the record stayed");
    assert_eq!(
        nul_access::deny(&NulDevice, &record).unwrap(),
        nul_access::Denied::NoRecord {
            foreign_entry: false
        }
    );

    let after = redirect_to_nul();

    eprintln!("AFTER {}", after.trim());
    assert!(
        !opened(&after),
        "the redirect still works after the removal: {after}"
    );
}

/// The command line as it is by default: the entry and its record, **no task and no copy of the program**; what the command says to an
/// entry nobody made; the re-apply; the removal. A hosted runner runs it, for it makes nothing that runs at start.
#[test]
fn the_command_line_makes_the_entry_and_its_record_and_nothing_else_unless_asked() {
    let _serial = setup();

    if !is_elevated() {
        eprintln!("SKIPPED: this account is not an elevated administrator");

        return;
    }

    let before = NulDevice.dacl().unwrap();

    if nul_access::in_place(&NulDevice)
        || data().join(nul_access::RECORD_FILE).exists()
        || task_exists()
    {
        eprintln!("SKIPPED: this machine has the NUL entry, its record or its task already (not this test's to remove)");

        return;
    }

    let _cleanup = Cleanup;
    let added = host(&["windows-allow-nul"]);

    assert_eq!(added.status.code(), Some(EXIT_OK), "{}", text(&added));
    assert!(text(&added).contains("Added one entry"), "{}", text(&added));
    assert!(
        text(&added).contains("lasts until the next restart"),
        "{}",
        text(&added)
    );

    let during = NulDevice.dacl().unwrap();

    assert!(
        during.contains("0x1201bf") && nul_access::in_place(&NulDevice) && during != before,
        "{during}"
    );
    assert!(
        data().join(nul_access::RECORD_FILE).is_file(),
        "no record of the entry"
    );
    assert!(
        !data().join(nul_access::PROGRAM_FILE).exists(),
        "a copy of the program was made without --persist"
    );
    assert!(!task_exists(), "a task was made without --persist");

    // A second run changes nothing and says so.
    let again = host(&["windows-allow-nul"]);

    assert_eq!(again.status.code(), Some(EXIT_OK), "{}", text(&again));
    assert!(
        text(&again).contains("Nothing was changed"),
        "{}",
        text(&again)
    );
    assert_eq!(NulDevice.dacl().unwrap(), during);

    // What a startup script runs after a restart: the entry is gone, and `--reapply` puts it back from the record.
    let wanted =
        winconfine::dacl::without_exact(&during, &["AC", "S-1-15-2-1"], nul_access::RIGHTS)
            .unwrap();

    NulDevice.replace(&during, &wanted).unwrap();
    assert_eq!(
        host(&["windows-allow-nul", "--reapply"]).status.code(),
        Some(EXIT_OK)
    );
    assert_eq!(NulDevice.dacl().unwrap(), during);

    // The removal: the list is the text it was, character for character, and the record is gone.
    let removed = host(&["windows-deny-nul"]);

    assert_eq!(removed.status.code(), Some(EXIT_OK), "{}", text(&removed));
    assert!(
        text(&removed).contains("exactly as they were"),
        "{}",
        text(&removed)
    );
    assert_eq!(NulDevice.dacl().unwrap(), before);
    assert!(
        !data().join(nul_access::RECORD_FILE).exists(),
        "the record stayed"
    );

    // A second removal changes nothing and says so; the re-apply with no record changes nothing either.
    let twice = host(&["windows-deny-nul"]);

    assert_eq!(twice.status.code(), Some(EXIT_OK), "{}", text(&twice));
    assert_eq!(NulDevice.dacl().unwrap(), before);
    assert_ne!(
        host(&["windows-allow-nul", "--reapply"]).status.code(),
        Some(EXIT_OK)
    );
    assert_eq!(NulDevice.dacl().unwrap(), before);

    // An entry nobody made (no record): allow leaves it alone and says so with an exit code of its own, and so does the removal.
    let by_hand = winconfine::dacl::with_ace(&before, "S-1-15-2-1", nul_access::RIGHTS, false)
        .expect("a list to add to");

    NulDevice.replace(&before, &by_hand).unwrap();

    let foreign = host(&["windows-allow-nul"]);

    assert_eq!(
        foreign.status.code(),
        Some(EXIT_FOREIGN),
        "{}",
        text(&foreign)
    );
    assert!(
        text(&foreign).contains("no record of making it"),
        "{}",
        text(&foreign)
    );
    assert!(!data().join(nul_access::RECORD_FILE).exists());
    assert_eq!(host(&["windows-deny-nul"]).status.code(), Some(EXIT_OK));

    let kept = NulDevice.dacl().unwrap();

    assert!(
        nul_access::in_place(&NulDevice),
        "the removal took out an entry it did not make"
    );

    NulDevice.replace(&kept, &before).unwrap();
    assert_eq!(NulDevice.dacl().unwrap(), before);
}

/// `--persist`, run for real: the copy of the program, the task, the task's own command, and the removal of both. **Not run on a hosted
/// runner, and skipped unless `NEORE_NUL_TASK_TEST=1`:** Windows Defender's behaviour model reported a boot task made by an unsigned
/// program as `Behavior:Win32/Persistence.A!ml` and quarantined the program (a guest, 2026-12-25,
/// `windows-confinement-measurements.md`, "The NUL step"), so a run on a runner would test the antivirus, and could remove the test
/// binary. The guests run it with the test binaries excluded from scanning.
#[test]
fn with_persist_the_command_line_makes_the_task_and_its_copy_and_the_removal_takes_them_out() {
    let _serial = setup();

    if std::env::var("NEORE_NUL_TASK_TEST").as_deref() != Ok("1") {
        eprintln!(
            "SKIPPED: NEORE_NUL_TASK_TEST is not 1 (this one makes a task that runs at every start)"
        );

        return;
    }

    if !is_elevated() {
        eprintln!("SKIPPED: this account is not an elevated administrator");

        return;
    }

    let before = NulDevice.dacl().unwrap();

    if nul_access::in_place(&NulDevice)
        || data().join(nul_access::RECORD_FILE).exists()
        || task_exists()
    {
        eprintln!("SKIPPED: this machine has the NUL entry, its record or its task already (not this test's to remove)");

        return;
    }

    let _cleanup = Cleanup;
    let added = host(&["windows-allow-nul", "--persist"]);

    assert_eq!(added.status.code(), Some(EXIT_OK), "{}", text(&added));
    assert!(text(&added).contains("Added one entry"), "{}", text(&added));
    assert!(text(&added).contains("boot") || text(&added).contains("at start"));

    let during = NulDevice.dacl().unwrap();

    assert!(
        during.contains("0x1201bf") && nul_access::in_place(&NulDevice) && during != before,
        "{during}"
    );
    assert!(
        data().join(nul_access::RECORD_FILE).is_file(),
        "no record of the entry"
    );
    assert!(
        data().join(nul_access::PROGRAM_FILE).is_file(),
        "no copy of the program for the task"
    );
    assert!(task_exists(), "no task");

    // A second run changes nothing and says so.
    let again = host(&["windows-allow-nul", "--persist"]);

    assert_eq!(again.status.code(), Some(EXIT_OK), "{}", text(&again));
    assert!(
        text(&again).contains("Nothing was changed"),
        "{}",
        text(&again)
    );
    assert_eq!(NulDevice.dacl().unwrap(), during);

    // What the task runs at start, run by hand: with the entry taken out of the device (a restart does that) it is put back.
    let wanted =
        winconfine::dacl::without_exact(&during, &["AC", "S-1-15-2-1"], nul_access::RIGHTS)
            .unwrap();

    NulDevice.replace(&during, &wanted).unwrap();
    assert!(!nul_access::in_place(&NulDevice));
    assert_eq!(
        host(&["windows-allow-nul", "--reapply"]).status.code(),
        Some(EXIT_OK)
    );
    assert_eq!(NulDevice.dacl().unwrap(), during);

    // The removal: the list is the text it was, character for character, the task and its program and the record are gone.
    let removed = host(&["windows-deny-nul"]);

    assert_eq!(removed.status.code(), Some(EXIT_OK), "{}", text(&removed));
    assert!(
        text(&removed).contains("exactly as they were"),
        "{}",
        text(&removed)
    );
    assert_eq!(NulDevice.dacl().unwrap(), before);
    assert!(
        !data().join(nul_access::RECORD_FILE).exists(),
        "the record stayed"
    );
    assert!(
        !data().join(nul_access::PROGRAM_FILE).exists(),
        "the program stayed"
    );
    assert!(!task_exists(), "the task stayed");

    // A second removal changes nothing and says so.
    let twice = host(&["windows-deny-nul"]);

    assert_eq!(twice.status.code(), Some(EXIT_OK), "{}", text(&twice));
    assert_eq!(NulDevice.dacl().unwrap(), before);
}

/// The check on a guest that has the entry (an administrator ran `windows-allow-nul`, a restart may have come since; without it the
/// test fails, which is the control): a confined git makes a repository and a commit, which it cannot without the entry (`could not
/// open '/dev/null'`). It names the folder it works in with `NEORE_NUL_GIT_WORK` (a folder outside the profile folders, which a
/// standard user's Tier B can enter) and is skipped without it, so no run in CI depends on a git or a folder this test does not make.
#[test]
fn with_the_entry_a_confined_git_makes_a_repository_and_a_commit() {
    let _serial = setup();

    let Some(work) = std::env::var_os("NEORE_NUL_GIT_WORK").map(PathBuf::from) else {
        eprintln!("SKIPPED: NEORE_NUL_GIT_WORK names no folder for the repository");

        return;
    };

    // Without the entry this test fails, with git's own words in the message (`could not open '/dev/null'`): that is the control.
    eprintln!("ENTRY in place: {}", nul_access::in_place(&NulDevice));

    let repository = work.join("git-nul");

    let _ = std::fs::remove_dir_all(&repository);
    std::fs::create_dir_all(&repository).unwrap();
    winconfine::force_tier(Some(Tier::AppContainer));

    let policy = policy(std::slice::from_ref(&work), NetworkTier::Off);
    let step = |name: &str, line: &str| format!("{line}; '{name} rc=' + $LASTEXITCODE");
    let script = [
        step("redirect", r#"cmd /c "echo hi > nul""#),
        step("version", "git --version"),
        step("init", "git init -q"),
        step(
            "write",
            "Set-Content -LiteralPath a.txt -Value hi; $global:LASTEXITCODE = 0",
        ),
        step("add", "git add a.txt"),
        step(
            "commit",
            "git -c user.name=a -c user.email=a@b commit -q -m one",
        ),
        step("status", "git status --short"),
        step("log", "git log --oneline"),
    ]
    .join("\n");
    let output = say(Dialect::PowerShell, &script, &repository, &policy);

    eprintln!("GIT {output}");

    for name in [
        "redirect", "version", "init", "write", "add", "commit", "status", "log",
    ] {
        assert!(output.contains(&format!("{name} rc=0")), "{name}: {output}");
    }

    assert!(
        !output.contains("/dev/null") && !output.contains("fatal"),
        "{output}"
    );

    // Not asserted: the entry does not cure the programs of git's Unix runtime (a second denial, the container's own named-object folder).
    // Printed so a guest shows it.
    let msys = say(
        Dialect::PowerShell,
        r#"& 'C:\Program Files\Git\usr\bin\sh.exe' -c 'echo hi' 2>&1; 'sh rc=' + $LASTEXITCODE"#,
        &repository,
        &policy,
    );

    winconfine::end_session();
    eprintln!("MSYS {msys}");

    let _ = std::fs::remove_dir_all(&repository);
}
