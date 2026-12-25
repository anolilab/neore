//! The decision, the refusals, and the launcher's own errors.

use std::process::Command;

use device_core::sandbox::{self, NetworkTier};
use device_core::shell::Dialect;
use device_core::test_dir::TestDir;
use device_core::winconfine::{self, Recovery, Tier};

use crate::{data_root, expected_tier, has_container, policy, run, setup};

#[test]
fn the_decision_is_reported_and_is_the_one_the_runner_should_have() {
    let _serial = setup();
    let decision = winconfine::decision();
    let done = Recovery {
        lines: Vec::new(),
        complete: true,
    };

    eprintln!("DECISION {}", decision.summary());

    assert!(
        decision.summary().starts_with("Windows confinement is on"),
        "{}",
        decision.summary()
    );
    assert_eq!(
        winconfine::notice(&done, &[]).as_deref(),
        Some(decision.summary().as_str())
    );
    assert!(matches!(
        winconfine::support(),
        sandbox::Support::Available(_)
    ));

    if let Some(expected) = expected_tier() {
        let tier = match decision.tier {
            Tier::Container => "container",
            Tier::AppContainer => "appcontainer",
            Tier::Refused => "refused",
        };

        assert_eq!(tier, expected, "{}", decision.summary());
    }
}

#[test]
fn where_neither_tier_works_the_tools_refuse_in_plain_words_and_the_setting_lets_them_run() {
    let _serial = setup();

    winconfine::force_tier(Some(Tier::Refused));

    let support = winconfine::support();
    let sandbox::Support::Unavailable(reason) = &support else {
        panic!("a refused tier reported a sandbox: {support:?}");
    };

    assert!(
        reason.starts_with("there is no shell sandbox on this operating system"),
        "{reason}"
    );

    let refused =
        sandbox::policy_for_call(&support, false, NetworkTier::Off, &[], None).unwrap_err();

    assert!(
        refused.contains("must run sandboxed") && refused.contains("Require sandbox"),
        "{refused}"
    );
    // With the person's setting off the tools run, unsandboxed, as before.
    assert!(
        sandbox::policy_for_call(&support, true, NetworkTier::Off, &[], None)
            .unwrap()
            .is_none()
    );

    winconfine::force_tier(None);
}

/// A folder that is approved and holds the data folder is refused before anything is granted or written: the launch file names the
/// program the unconfined launcher will start and the specification it starts it under, so a command that could rewrite it would
/// choose its own confinement.
#[test]
fn an_approved_folder_that_holds_the_data_folder_is_refused_before_anything_is_granted() {
    let _serial = setup();
    let root = std::fs::canonicalize(data_root()).unwrap();

    for tier in [Tier::Container, Tier::AppContainer] {
        if tier == Tier::Container && !has_container("the data folder inside an approved folder") {
            continue;
        }

        winconfine::force_tier(Some(tier));

        let policy = policy(std::slice::from_ref(&root), NetworkTier::Off);
        let refused = run(
            Dialect::PowerShell,
            "Write-Output no",
            &root,
            &policy,
            false,
        )
        .unwrap_err();

        assert!(
            refused.contains("holds the app's data folder"),
            "{tier:?}: {refused}"
        );
        assert!(
            !data_dir_has_a_journal(),
            "{tier:?}: something was granted before the refusal"
        );
    }
}

fn data_dir_has_a_journal() -> bool {
    crate::data_dir()
        .join("confine")
        .join("journal.json")
        .exists()
}

#[test]
fn the_launcher_names_what_went_wrong_and_never_panics() {
    let _serial = setup();
    let dir = TestDir::new("confine-launcher");
    let launcher = env!("CARGO_BIN_EXE_neore-host");

    // No argument, a file that is not there, a file that is not a launch file, and files that name no mechanism, or one with what it
    // needs missing.
    std::fs::write(dir.path().join("bad.json"), "not json").unwrap();

    for (name, text) in [
        (
            "tier.json",
            r#"{"tier":"nope","cwd":"C:\\","program":"C:\\Windows\\System32\\cmd.exe","args":[],"env":[]}"#,
        ),
        (
            "none.json",
            r#"{"cwd":"C:\\","program":"C:\\Windows\\System32\\cmd.exe","args":[],"env":[]}"#,
        ),
        (
            "nospec.json",
            r#"{"tier":"container","cwd":"C:\\","program":"C:\\Windows\\System32\\cmd.exe","args":[],"env":[]}"#,
        ),
    ] {
        std::fs::write(dir.path().join(name), text).unwrap();
    }

    let mut cases = vec![vec!["confine-run".to_owned()]];

    for name in [
        "missing.json",
        "bad.json",
        "tier.json",
        "none.json",
        "nospec.json",
    ] {
        cases.push(vec![
            "confine-run".into(),
            dir.path().join(name).display().to_string(),
        ]);
    }

    for arguments in cases {
        let output = Command::new(launcher).args(&arguments).output().unwrap();

        assert_eq!(
            output.status.code(),
            Some(0xE000_0002_u32 as i32),
            "{arguments:?}"
        );
        assert!(
            String::from_utf8_lossy(&output.stderr).starts_with("neore confinement: "),
            "{arguments:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
}

/// The shell's own "could not enter the folder" code is a number the confined command can print too, and the signal that it started is
/// a file in a folder the command can delete. Neither is evidence the host may use to run a command **without** its sandbox: a command
/// that forges both must be run once, confined, however the setting stands.
#[test]
fn a_confined_command_that_forges_the_shells_failure_is_never_run_again_without_the_sandbox() {
    let _serial = setup();

    winconfine::force_tier(Some(Tier::AppContainer));

    let dir = TestDir::new("winconfine-forged-exit").canonical();
    let project = dir.path().join("project");

    std::fs::create_dir_all(&project).unwrap();

    let policy = policy(std::slice::from_ref(&project), NetworkTier::Off);

    // Where Tier B cannot be set up for this account (a standard user without the machine-wide entry) the host runs the command
    // without the sandbox on **its own** evidence, which is what this test is not about.
    if let Err(why) = run(Dialect::PowerShell, "'ok'", &project, &policy, false) {
        eprintln!("SKIPPED: a command cannot run confined here: {why}");

        return;
    }

    // The start file goes first, so the host can lose its race to see it (and read the exit as the shell's own, not the command's).
    let line = "[System.IO.File]::Delete($env:NEORE_SHELL_STARTED_FILE); Add-Content -LiteralPath marker.txt -Value 'ran'; exit 20052";
    let (mut as_the_commands_own, mut as_the_shells) = (0, 0);

    // The host's polling is where such a command can win, so it is tried more than once.
    for attempt in 0..8 {
        let _ = std::fs::remove_file(project.join("marker.txt"));

        let result = run(Dialect::PowerShell, line, &project, &policy, true);
        let said = match &result {
            Ok(done) => done.output.clone(),
            Err(error) => error.clone(),
        };
        let times = std::fs::read_to_string(project.join("marker.txt"))
            .unwrap_or_default()
            .lines()
            .count();

        // Whichever way the race went, the command ran once, confined, and was not started again outside.
        assert_eq!(
            times, 1,
            "attempt {attempt}: the command ran {times} times: {said}"
        );
        assert!(
            !said.contains("WITHOUT a sandbox"),
            "attempt {attempt}: it ran again without the sandbox: {said}"
        );

        match result {
            // The host saw the start in time: the 20052 is the command's own exit.
            Ok(done) => {
                assert_eq!(done.exit_code, Some(20052), "attempt {attempt}: {said}");
                as_the_commands_own += 1;
            }
            // The host did not: it says the shell could not enter its folder, and the setting being off changes nothing.
            Err(error) => {
                assert!(
                    error.contains("could not enter the working folder"),
                    "attempt {attempt}: {error}"
                );
                as_the_shells += 1;
            }
        }
    }

    eprintln!("FORGED EXIT: {as_the_commands_own} read as the command's own, {as_the_shells} as the shell's");
}
