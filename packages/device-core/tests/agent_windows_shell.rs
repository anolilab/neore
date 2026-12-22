//! The first-party agent's PowerShell on Windows: quoting, exit codes, UTF-8, the environment, the cancel and the timeout, through both shells (`pwsh` and Windows PowerShell 5.1), as the command tool runs them.
//!
//! **Nothing here could be run where it was written** (the code was written on macOS and Linux and only type-checked for
//! Windows): `windows-latest` is the evidence. Each test is small and says what failed and what it saw.
//!
//! `cargo test --no-default-features --features agent --test agent_windows_shell -- --test-threads=2`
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

use std::sync::Arc;
use std::time::{Duration, Instant};

use std::path::Path;

use device_core::shell::{self, Dialect, Group};
use device_core::winpath;
use serde_json::json;
use toolkit::{call, folder, kit, tool};
use windows_common::{
    gone, options, patience, pids_in, ps, tree, tree_command, unsandboxed, why, BOTH,
};

#[test]
fn without_a_sandbox_the_file_tools_and_the_shell_refuse_and_say_why_unless_the_setting_is_off() {
    let (_dir, proj) = tree("win-no-sandbox");
    let required = kit(&proj);
    let off = unsandboxed(&proj);

    for (name, input) in [
        ("write_file", json!({ "path": "w.txt", "content": "x" })),
        ("powershell", json!({ "command": "Write-Output hi" })),
    ] {
        let refusal = call(&required, &proj, name, input.clone()).unwrap_err();

        assert!(
            refusal.contains("on Windows only Neore's own agent has one")
                && refusal.contains("Require sandbox"),
            "{name} with the setting on: {refusal}"
        );
        assert!(
            call(&off, &proj, name, input).is_ok(),
            "{name} with the setting off was refused"
        );
    }

    // Reading and listing never needed a sandbox.
    assert!(call(&required, &proj, "read_file", json!({ "path": "a.txt" })).is_ok());
}

#[test]
fn the_command_tool_is_named_and_described_for_powershell() {
    let (_dir, proj) = tree("win-tool-name");
    let tools = kit(&proj);
    let names: Vec<String> = tools.tools().iter().map(|tool| tool.spec().name).collect();

    assert!(names.contains(&"powershell".to_owned()), "{names:?}");
    assert!(!names.contains(&"bash".to_owned()), "{names:?}");

    let shell = tool(&tools, "powershell");
    let description = shell.spec().description;

    assert!(
        description.contains("PowerShell")
            && description.contains("single quotes")
            && description.contains("backtick"),
        "{description}"
    );
    // The permission request names the command the model wrote.
    assert!(shell
        .title(&json!({ "command": "Get-Date; dir" }))
        .contains("Run: Get-Date; dir"));
}

#[test]
fn windows_powershell_5_1_is_always_there_and_pwsh_is_taken_when_it_is() {
    let line = "$PSVersionTable.PSVersion.Major";
    let classic = ps(Dialect::PowerShell51, line);

    assert_eq!(
        classic.output.trim(),
        "5",
        "Windows PowerShell 5.1 did not say 5:{}",
        why(Dialect::PowerShell51, line, &classic)
    );

    let preferred = ps(Dialect::PowerShell, line);
    let major: u32 = preferred.output.trim().parse().unwrap_or_else(|_| {
        panic!(
            "the preferred PowerShell said no version:{}",
            why(Dialect::PowerShell, line, &preferred)
        )
    });

    // `windows-latest` has PowerShell 7 on its PATH; a machine without it falls back to 5.1.
    let has_pwsh = std::env::var_os("PATH").is_some_and(|path| {
        std::env::split_paths(&path).any(|entry| entry.join("pwsh.exe").is_file())
    });

    assert_eq!(
        major >= 7,
        has_pwsh,
        "pwsh on the PATH: {has_pwsh}, version used: {major}"
    );
}

#[test]
fn exit_codes_mean_what_a_shell_says() {
    for dialect in BOTH {
        for (line, code) in [
            ("Write-Output ok", 0),
            ("exit 3", 3),
            ("cmd /c exit 4", 4),
            ("cmd /c exit 0", 0),
            ("cmd /c exit 4; Write-Output after", 0),
            ("Get-Item C:\\no\\such\\file.txt", 1),
            ("Write-Error 'e'", 1),
            ("throw 'x'", 1),
            ("& { exit 7 }", 7),
        ] {
            let done = ps(dialect, line);

            assert_eq!(
                done.exit_code,
                Some(code),
                "{line:?} ended with the wrong exit code:{}",
                why(dialect, line, &done)
            );
        }
    }
}

#[test]
fn quoting_reaches_powershell_unchanged() {
    for dialect in BOTH {
        for (line, printed) in [
            ("Write-Output 'it''s'", "it's"),
            ("Write-Output \"a b\"", "a b"),
            ("$x = 'sp ace'; Write-Output \"[$x]\"", "[sp ace]"),
            ("Write-Output \"`$HOME\"", "$HOME"),
            ("Write-Output '$HOME'", "$HOME"),
            ("Write-Output \"tab`there\"", "tab\there"),
            ("Write-Output 'a & b | c > d'", "a & b | c > d"),
            ("Write-Output 100%", "100%"),
            ("Write-Output 'q\"uote'", "q\"uote"),
            ("Write-Output 'C:\\x\\y'", "C:\\x\\y"),
            ("cmd /c echo hello world", "hello world"),
            ("$a = 1; $b = 2; $a + $b", "3"),
        ] {
            let done = ps(dialect, line);

            assert_eq!(
                done.output.trim_end_matches(['\r', '\n']),
                printed,
                "{line:?} printed the wrong text:{}",
                why(dialect, line, &done)
            );
        }
    }
}

#[test]
fn output_is_utf8_in_both_directions() {
    let text = "héllo ✓ 日本 😀";

    for dialect in BOTH {
        let line = format!("Write-Output '{text}'");
        let done = ps(dialect, &line);

        assert!(
            done.output.contains(text),
            "the text did not come back whole:{}",
            why(dialect, &line, &done)
        );
    }
}

#[test]
fn stdin_is_closed_and_no_progress_or_error_is_wrapped_in_clixml() {
    for dialect in BOTH {
        let line = "$l = [Console]::In.ReadLine(); if ($null -eq $l -or $l -eq '') { 'eof' } else { 'got' }";
        let eof = ps(dialect, line);

        assert_eq!(
            eof.output.trim(),
            "eof",
            "stdin was not closed:{}",
            why(dialect, line, &eof)
        );

        let line = "Write-Progress -Activity a -Status b; Write-Output done";
        let progress = ps(dialect, line);

        assert_eq!(
            progress.output.trim(),
            "done",
            "a progress record reached the output:{}",
            why(dialect, line, &progress)
        );

        let line = "Write-Error 'boom'";
        let error = ps(dialect, line);

        assert!(
            error.output.contains("boom")
                && !error.output.contains("#< CLIXML")
                && !error.output.contains("<Objs"),
            "an error came back wrapped or lost:{}",
            why(dialect, line, &error)
        );
    }
}

#[test]
fn a_script_runs_under_the_execution_policy_of_this_process_only() {
    let dir = folder("win-policy");

    std::fs::write(dir.join("s.ps1"), "Write-Output 'script ran'").unwrap();

    for dialect in BOTH {
        let line = format!("& '{}'", winpath::plain(&dir.join("s.ps1")).display());
        let done = ps(dialect, &line);

        assert_eq!(
            done.output.trim(),
            "script ran",
            "the script did not run:{}",
            why(dialect, &line, &done)
        );
    }
}

#[test]
fn the_environment_is_cleared_but_powershell_still_starts() {
    std::env::set_var("NEORE_TEST_PLANTED_KEY", "sk-planted-win-1234");

    assert!(
        std::env::var("NEORE_TEST_PLANTED_KEY").is_ok(),
        "the control: this process holds it"
    );

    for dialect in BOTH {
        let line = "if (Test-Path Env:NEORE_TEST_PLANTED_KEY) { 'leaked' } else { 'clean' }; $env:SystemRoot";
        let done = ps(dialect, line);

        assert!(
            done.output.contains("clean"),
            "the planted variable reached the command:{}",
            why(dialect, line, &done)
        );
        assert!(
            done.output.to_lowercase().contains("windows"),
            "SystemRoot did not reach the command:{}",
            why(dialect, line, &done)
        );
    }
}

/// Runs the wrapper of `line` as the agent's shell does, directly, with `before` ahead of it and the start variable `event`
/// (none: not set), in the cleared-environment way a test can: the program's own start, no job. Returns the exit code.
fn run_wrapper(dialect: Dialect, before: &str, event: Option<&str>, line: &str) -> Option<i32> {
    let program = device_core::powershell::program(dialect == Dialect::PowerShell51)
        .expect("a PowerShell to run");
    let script = format!("{before}{}", device_core::powershell::script(line));
    let mut command = std::process::Command::new(program);

    command
        .args(device_core::powershell::arguments_for_script(&script))
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .env_remove(device_core::powershell::START_EVENT_VARIABLE);

    if let Some(name) = event {
        command.env(device_core::powershell::START_EVENT_VARIABLE, name);
    }

    command.status().unwrap().code()
}

#[test]
fn a_shell_that_cannot_confirm_it_is_unrestricted_runs_nothing() {
    let dir = folder("win-not-started");

    for dialect in BOTH {
        let marker = dir.join(format!("{dialect:?}.txt"));
        let line = format!(
            "Set-Content -Path '{}' -Value ran",
            winpath::plain(&marker).display()
        );

        // The control: the same wrapper with nothing in the way runs the command.
        assert_eq!(
            run_wrapper(dialect, "", None, &line),
            Some(0),
            "{dialect:?}: the control did not run"
        );
        assert!(marker.exists(), "{dialect:?}: the control wrote no marker");
        std::fs::remove_file(&marker).unwrap();

        // A shell in a language mode that is not full (a policy put it there) is not run in: its own exit code, no command.
        let constrained = "$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'\n";

        assert_eq!(
            run_wrapper(dialect, constrained, None, &line),
            Some(device_core::powershell::NOT_STARTED_EXIT),
            "{dialect:?}: a constrained shell did not stop with the not-started code"
        );
        assert!(
            !marker.exists(),
            "{dialect:?}: the command ran in a constrained shell"
        );

        // A start event the shell cannot open: the command does not run, and the code says so.
        assert_eq!(
            run_wrapper(dialect, "", Some("Local\\neore-no-such-event"), &line),
            Some(device_core::powershell::NOT_STARTED_EXIT),
            "{dialect:?}: a start event that cannot be opened did not stop the run"
        );
        assert!(
            !marker.exists(),
            "{dialect:?}: the command ran although the shell could not signal its start"
        );
    }
}

#[test]
fn a_run_says_it_started_once_its_shell_was_up() {
    // Several times: a command this quick can be over before the run's next look, and it must still read as started.
    for dialect in BOTH {
        for _ in 0..6 {
            let done = ps(dialect, "Write-Output up");

            assert!(
                done.started,
                "the run never saw its shell's start signal:{}",
                why(dialect, "Write-Output up", &done)
            );
        }
    }
}

#[test]
fn a_cmd_shim_runs_through_powershell() {
    let dir = folder("win-shim");
    let shim = dir.join("shim.cmd");

    std::fs::write(&shim, "@echo off\r\necho shim got %1\r\n").unwrap();

    for dialect in BOTH {
        let line = format!("& '{}' 'a b'", winpath::plain(&shim).display());
        let done = ps(dialect, &line);

        assert!(
            done.output.contains("shim got") && done.output.contains("a b"),
            "the shim did not run through PowerShell:{}",
            why(dialect, &line, &done)
        );
    }
}

#[test]
fn a_timeout_ends_the_command_and_a_cancel_ends_it_during_output() {
    for dialect in BOTH {
        let started = Instant::now();
        let slow = shell::run_with(
            "Start-Sleep 60",
            &std::env::temp_dir(),
            &options(dialect, Duration::from_secs(2)),
        )
        .unwrap();

        assert!(
            slow.timed_out,
            "the command was not stopped:{}",
            why(dialect, "Start-Sleep 60", &slow)
        );
        // Stopped, not run to its end (it sleeps for 60 s): a start of seconds and a 2 s timeout come to far less.
        assert!(
            started.elapsed() < Duration::from_secs(50),
            "{dialect:?}: it took {:?}",
            started.elapsed()
        );

        let group = Arc::new(Group::default());
        let running = {
            let group = Arc::clone(&group);

            std::thread::spawn(move || {
                let owner = group.owner();
                let mut with_owner = options(dialect, Duration::from_secs(120));

                with_owner.owner = Some(owner);

                shell::run_with(
                    "1..100000 | ForEach-Object { \"line $_\"; Start-Sleep -Milliseconds 20 }",
                    &std::env::temp_dir(),
                    &with_owner,
                )
            })
        };

        std::thread::sleep(Duration::from_millis(2500));

        let cancelled = Instant::now();

        group.kill_all();

        let result = running.join().unwrap();

        assert_eq!(
            result.as_ref().err().map(String::as_str),
            Some("cancelled"),
            "{dialect:?}: a cancel during output gave {result:?}"
        );
        assert!(
            cancelled.elapsed() < Duration::from_secs(10),
            "{dialect:?}: the cancel took {:?}",
            cancelled.elapsed()
        );
    }
}

#[test]
fn a_cancel_ends_every_process_the_command_started() {
    for dialect in BOTH {
        let dir = folder("win-tree");
        let pids = dir.join("pids.txt");
        let line = tree_command(&pids);
        // The shell itself, before the tree: a shell that cannot print a word could not have written a file either.
        let warmed = Instant::now();
        let ready = ps(dialect, "Write-Output ready");
        let within = patience(warmed.elapsed());

        assert_eq!(
            ready.output.trim(),
            "ready",
            "the shell did not start:{}",
            why(dialect, "Write-Output ready", &ready)
        );
        let group = Arc::new(Group::default());
        let running = {
            let group = Arc::clone(&group);

            std::thread::spawn(move || {
                let mut with_owner = options(dialect, Duration::from_secs(120));

                with_owner.owner = Some(group.owner());

                shell::run_with(&line, &std::env::temp_dir(), &with_owner)
            })
        };
        let found = pids_in(&format!("{dialect:?}"), &pids, within);

        group.kill_all();

        let result = running.join().unwrap();

        assert_eq!(
            result.as_ref().err().map(String::as_str),
            Some("cancelled"),
            "{dialect:?}: {result:?}"
        );

        for pid in found {
            gone(
                &format!("{dialect:?}: a process of the cancelled command"),
                pid,
            );
        }
    }
}

/// What a tool's Windows PowerShell 5.1 searches for modules: the system's own folders, as `powershell::system_module_path`
/// builds them from this machine's `ProgramFiles` and `SystemRoot`, and none of the person's, a project's or a third party's.
#[test]
fn a_tool_windows_powershell_5_1_searches_only_the_system_module_folders() {
    let expected = device_core::powershell::system_module_path(
        std::env::var("ProgramFiles").ok().as_deref(),
        std::env::var("SystemRoot").ok().as_deref(),
        |folder| Path::new(folder).is_dir(),
    )
    .expect("this machine has Windows PowerShell's system module folders");
    let line = "$env:PSModulePath";
    let seen = ps(Dialect::PowerShell51, line);

    assert_eq!(
        seen.output.trim(),
        expected,
        "the tool's module path is not the system's:{}",
        why(Dialect::PowerShell51, line, &seen)
    );
}
