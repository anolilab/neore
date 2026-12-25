//! The first-party agent's tools called directly: confinement, the write guard, edits, the shell, permission and scrub.
//! The ACP-driven cases (a request for permission answered, a cancel, the recorded-session replay) are in
//! `agent_session.rs`, and the binary's hardening and secrets in `agent_hardening.rs`.
//!
//! `cargo test --no-default-features --features agent --test agent_tools`
#![cfg(all(feature = "agent", unix))]

#[path = "common/http_mock.rs"]
mod http_mock;
#[path = "common/model_mock.rs"]
mod model_mock;
#[path = "common/toolkit.rs"]
mod toolkit;

use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::time::{Duration, Instant};

use device_core::agent::{Ctx, Scrubber, Toolkit};
use device_core::agent_policy::AgentPolicy;
use device_core::test_dir::TestDir;
use serde_json::{json, Value};
use toolkit::{call, ctx, folder, kit, ok, policy, refused, tool};

// --- read_file and list ---------------------------------------------------------------------------------------------

#[test]
fn read_file_numbers_lines_and_reads_a_range() {
    let dir = folder("tools-read");
    let kit = kit(&dir);
    let numbered: String = (1..=10).map(|n| format!("line {n}\n")).collect();

    std::fs::write(dir.join("a.txt"), &numbered).unwrap();

    let whole = ok(call(&kit, &dir, "read_file", json!({ "path": "a.txt" })));

    assert!(whole.starts_with("     1\tline 1\n"), "{whole}");
    assert!(whole.ends_with("    10\tline 10"), "{whole}");

    let part = ok(call(
        &kit,
        &dir,
        "read_file",
        json!({ "path": "a.txt", "offset": 3, "limit": 2 }),
    ));

    assert!(part.starts_with("     3\tline 3\n     4\tline 4"), "{part}");
    assert!(
        part.contains("lines 3 to 4 of 10") && part.contains("offset 5"),
        "{part}"
    );
}

#[test]
fn list_shows_folders_with_a_slash() {
    let dir = folder("tools-list");
    let kit = kit(&dir);

    std::fs::create_dir_all(dir.join("src")).unwrap();
    std::fs::write(dir.join("a.txt"), "x").unwrap();

    let listing = ok(call(&kit, &dir, "list", json!({})));

    assert!(
        listing.contains("src/") && listing.contains("a.txt  1 bytes"),
        "{listing}"
    );
}

// --- what the tools say about themselves ------------------------------------------------------------------------------

#[test]
fn the_shell_and_write_descriptions_say_where_a_command_may_write_and_what_counts_as_a_read() {
    let dir = folder("tools-descriptions");
    let kit = kit(&dir);
    let shell = tool(&kit, "bash").spec().description;
    let write = tool(&kit, "write_file").spec().description;

    assert!(
        shell.contains("can write only in the approved folders")
            && shell.contains("$TMPDIR")
            && shell.contains("new for each command")
            && shell.contains("/tmp is not writable")
            && shell.contains("home folder is hidden")
            && shell.contains("Keep any file a later command needs in the working folder"),
        "{shell}"
    );
    assert!(
        write.contains("read whole with read_file")
            && write.contains("printed by a shell command does not count"),
        "{write}"
    );
}

// --- (a) paths outside the folder -----------------------------------------------------------------------------------

#[test]
fn a_forged_dotdot_or_symlinked_path_outside_the_folder_is_refused() {
    let dir = folder("tools-outside");
    let root = dir.join("proj");
    let outside = dir.join("outside");

    std::fs::create_dir_all(&root).unwrap();
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(outside.join("secret.txt"), "OUTSIDE-CONTENT").unwrap();
    std::os::unix::fs::symlink(outside.join("secret.txt"), root.join("link.txt")).unwrap();
    std::os::unix::fs::symlink(&outside, root.join("linkdir")).unwrap();

    let kit = kit(&root);
    let absolute = outside.join("secret.txt").to_string_lossy().into_owned();

    for path in [
        "../outside/secret.txt",
        absolute.as_str(),
        "link.txt",
        "./sub/../../outside/secret.txt",
    ] {
        let error = refused(call(&kit, &root, "read_file", json!({ "path": path })));

        assert!(!error.contains("OUTSIDE-CONTENT"), "{path}: {error}");
    }

    for path in ["../outside/new.txt", "linkdir/new.txt", absolute.as_str()] {
        refused(call(
            &kit,
            &root,
            "write_file",
            json!({ "path": path, "content": "x" }),
        ));
        refused(call(
            &kit,
            &root,
            "edit_file",
            json!({ "path": path, "old_string": "OUTSIDE", "new_string": "x" }),
        ));
    }

    refused(call(&kit, &root, "list", json!({ "path": "../outside" })));

    assert_eq!(
        std::fs::read_to_string(outside.join("secret.txt")).unwrap(),
        "OUTSIDE-CONTENT"
    );
    assert!(!outside.join("new.txt").exists());
}

#[test]
fn a_working_folder_or_root_the_model_supplies_is_ignored() {
    let dir = folder("tools-ignored");
    let root = dir.join("proj");
    let other = dir.join("other");

    std::fs::create_dir_all(&root).unwrap();
    std::fs::create_dir_all(&other).unwrap();
    std::fs::write(other.join("o.txt"), "OTHER").unwrap();

    let kit = kit(&root);
    let printed = ok(call(
        &kit,
        &root,
        "bash",
        json!({ "command": "pwd -P", "cwd": other, "roots": [other] }),
    ));

    assert_eq!(printed.trim(), root.to_string_lossy());
    refused(call(
        &kit,
        &root,
        "read_file",
        json!({ "path": "o.txt", "root": other, "cwd": other }),
    ));

    // A session opened outside every approved folder gets nothing.
    let stray = Ctx {
        cwd: other.to_string_lossy().into_owned(),
        ..ctx(&root)
    };
    let error = refused(tool(&kit, "read_file").run(
        &stray,
        json!({ "path": "o.txt" }),
        &AtomicBool::new(false),
    ));

    assert!(error.contains("not an approved folder"), "{error}");
}

// --- (d) no policy --------------------------------------------------------------------------------------------------

#[test]
fn a_tool_with_no_usable_policy_refuses() {
    let dir = folder("tools-nopolicy");
    let off = Toolkit::new(Err("no policy was given".into()), Scrubber::default());

    std::fs::write(dir.join("a.txt"), "x").unwrap();

    for (name, input) in [
        ("read_file", json!({ "path": "a.txt" })),
        ("write_file", json!({ "path": "b.txt", "content": "x" })),
        (
            "edit_file",
            json!({ "path": "a.txt", "old_string": "x", "new_string": "y" }),
        ),
        ("list", json!({})),
        ("bash", json!({ "command": "echo hi" })),
    ] {
        let error = refused(call(&off, &dir, name, input));

        assert!(error.contains("no usable policy"), "{name}: {error}");
    }

    assert!(!dir.join("b.txt").exists());

    // A policy that is there but cannot be used (here: no folder left) fails closed the same way.
    let none = AgentPolicy::parse(r#"{"roots":["/nonexistent-neore-folder"],"dataDir":null}"#)
        .unwrap()
        .resolve();

    assert!(none.is_err());
}

// --- the write guard and edits --------------------------------------------------------------------------------------

#[test]
fn write_file_replaces_only_a_file_that_was_read_whole_and_has_not_changed() {
    let dir = folder("tools-writeguard");
    let kit = kit(&dir);
    let write = |content: &str| {
        call(
            &kit,
            &dir,
            "write_file",
            json!({ "path": "f.txt", "content": content }),
        )
    };
    let read = |input: Value| ok(call(&kit, &dir, "read_file", input));

    // A new file, and an existing empty one, need no read.
    ok(write("one\n"));
    std::fs::write(dir.join("empty.txt"), "").unwrap();
    ok(call(
        &kit,
        &dir,
        "write_file",
        json!({ "path": "empty.txt", "content": "now" }),
    ));

    // A file the agent wrote itself can be replaced again.
    ok(write("two\n"));

    // A file it never read: refused.
    std::fs::write(dir.join("g.txt"), "theirs\n1\n2\n3\n").unwrap();

    let error = refused(call(
        &kit,
        &dir,
        "write_file",
        json!({ "path": "g.txt", "content": "mine" }),
    ));

    assert!(error.contains("read it with read_file first"), "{error}");
    assert_eq!(
        std::fs::read_to_string(dir.join("g.txt")).unwrap(),
        "theirs\n1\n2\n3\n"
    );

    // A file printed by a shell command is not a read: the output of a command is cut, scrubbed and anything the command
    // chooses to print, so it never stands in for the file. The refusal says what does count and what to do.
    ok(call(&kit, &dir, "bash", json!({ "command": "cat g.txt" })));

    let after_cat = refused(call(
        &kit,
        &dir,
        "write_file",
        json!({ "path": "g.txt", "content": "mine" }),
    ));

    assert!(
        after_cat.contains("not read whole with read_file")
            && after_cat.contains("shell command does not count")
            && after_cat.contains("read it with read_file first and write it again"),
        "{after_cat}"
    );
    assert_eq!(
        std::fs::read_to_string(dir.join("g.txt")).unwrap(),
        "theirs\n1\n2\n3\n"
    );

    // Read in part: refused.
    read(json!({ "path": "g.txt", "limit": 2 }));
    refused(call(
        &kit,
        &dir,
        "write_file",
        json!({ "path": "g.txt", "content": "mine" }),
    ));

    // Read whole: allowed.
    read(json!({ "path": "g.txt" }));
    ok(call(
        &kit,
        &dir,
        "write_file",
        json!({ "path": "g.txt", "content": "mine" }),
    ));

    // Read whole, then changed by someone else: refused.
    read(json!({ "path": "g.txt" }));
    std::fs::write(dir.join("g.txt"), "changed under it").unwrap();
    refused(call(
        &kit,
        &dir,
        "write_file",
        json!({ "path": "g.txt", "content": "mine again" }),
    ));
    assert_eq!(
        std::fs::read_to_string(dir.join("g.txt")).unwrap(),
        "changed under it"
    );

    // Another session's read does not count.
    read(json!({ "path": "g.txt" }));

    let other = Ctx {
        session: "s2".into(),
        ..ctx(&dir)
    };

    refused(tool(&kit, "write_file").run(
        &other,
        json!({ "path": "g.txt", "content": "x" }),
        &AtomicBool::new(false),
    ));
}

#[test]
fn edit_file_changes_one_exact_match_keeps_line_endings_and_says_what_it_did() {
    let dir = folder("tools-edit");
    let kit = kit(&dir);
    let edit = |old: &str, new: &str, all: bool| {
        call(
            &kit,
            &dir,
            "edit_file",
            json!({ "path": "e.txt", "old_string": old, "new_string": new, "replace_all": all }),
        )
    };

    std::fs::write(
        dir.join("e.txt"),
        "let a = 1;\r\nlet b = 2;\r\nlet b = 2;\r\n",
    )
    .unwrap();

    // Several matches ask for more context and change nothing.
    let error = refused(edit("let b = 2;", "let b = 3;", false));

    assert!(error.contains("2 places"), "{error}");

    ok(edit("let a = 1;", "let a = 10;", false));
    assert_eq!(
        std::fs::read_to_string(dir.join("e.txt")).unwrap(),
        "let a = 10;\r\nlet b = 2;\r\nlet b = 2;\r\n",
        "CRLF is kept"
    );

    ok(edit("let b = 2;", "let b = 3;", true));
    assert_eq!(
        std::fs::read_to_string(dir.join("e.txt")).unwrap(),
        "let a = 10;\r\nlet b = 3;\r\nlet b = 3;\r\n"
    );

    // A near match (curly quotes) is accepted and the result says so.
    std::fs::write(dir.join("q.txt"), "say “hi”\n").unwrap();

    let done = ok(call(
        &kit,
        &dir,
        "edit_file",
        json!({ "path": "q.txt", "old_string": "say \"hi\"", "new_string": "say hello" }),
    ));

    assert!(done.contains("quote style"), "{done}");
    assert_eq!(
        std::fs::read_to_string(dir.join("q.txt")).unwrap(),
        "say hello\n"
    );

    // A miss shows the closest lines; a file that is not text is not touched.
    let miss = refused(edit("let c = 4;", "x", false));

    assert!(miss.contains("closest lines"), "{miss}");

    std::fs::write(dir.join("bin.dat"), [0u8, 159, 146, 150]).unwrap();
    refused(call(
        &kit,
        &dir,
        "edit_file",
        json!({ "path": "bin.dat", "old_string": "a", "new_string": "b" }),
    ));
    std::fs::write(dir.join("latin.txt"), b"caf\xe9 = 1\n").unwrap();
    refused(call(
        &kit,
        &dir,
        "edit_file",
        json!({ "path": "latin.txt", "old_string": "1", "new_string": "2" }),
    ));
    assert_eq!(
        std::fs::read(dir.join("latin.txt")).unwrap(),
        b"caf\xe9 = 1\n"
    );
}

// --- bash -----------------------------------------------------------------------------------------------------------

#[test]
fn bash_caps_its_output_and_keeps_the_whole_in_a_file_the_model_can_read() {
    let dir = folder("tools-bash");
    let kit = kit(&dir);
    let printed = ok(call(
        &kit,
        &dir,
        "bash",
        json!({ "command": "seq 1 30000" }),
    ));

    assert!(printed.len() < 40_000, "{} bytes", printed.len());
    assert!(
        printed.contains("bytes of output left out") && printed.starts_with("1\n2\n"),
        "{printed}"
    );
    assert!(printed.contains("30000"), "the tail is kept");

    let saved = printed
        .split("is in ")
        .nth(1)
        .and_then(|rest| rest.split(';').next())
        .unwrap()
        .to_owned();
    let whole = ok(call(
        &kit,
        &dir,
        "read_file",
        json!({ "path": saved, "offset": 29999, "limit": 2 }),
    ));

    assert!(
        whole.contains("29999") && whole.contains("30000"),
        "{whole}"
    );

    // The scratch folder is read-only to the model's other paths: another temp file is refused.
    let stray = std::env::temp_dir().join(format!("neore-stray-{}.txt", std::process::id()));

    std::fs::write(&stray, "x").unwrap();
    refused(call(&kit, &dir, "read_file", json!({ "path": stray })));

    let _ = std::fs::remove_file(stray);

    kit.shutdown();
    assert!(
        !Path::new(&saved).exists(),
        "the scratch folder is removed at the end"
    );
}

#[test]
fn bash_reports_an_exit_code_and_stops_a_command_at_its_timeout() {
    let dir = folder("tools-bash-exit");
    let kit = kit(&dir);

    assert!(ok(call(
        &kit,
        &dir,
        "bash",
        json!({ "command": "echo out; exit 3" })
    ))
    .starts_with("exit code 3\nout"));

    let started = Instant::now();
    let stopped = ok(call(
        &kit,
        &dir,
        "bash",
        json!({ "command": "sleep 30", "timeout": 1 }),
    ));

    assert!(stopped.contains("stopped after 1 s"), "{stopped}");
    assert!(started.elapsed() < Duration::from_secs(10));
}

/// The tools on a computer that has no sandbox, as the person left "Require sandbox" (`allow_unsandboxed` false) or turned
/// it off.
fn without_a_sandbox(root: &Path, allow_unsandboxed: bool) -> std::sync::Arc<Toolkit> {
    let mut policy = policy(root);

    policy.shell.allow_unsandboxed = allow_unsandboxed;

    let mut resolved = policy.resolve().unwrap();

    resolved.confinement.pretend_no_sandbox = true;

    Toolkit::new(Ok(resolved), Scrubber::default())
}

#[test]
fn with_no_sandbox_and_the_setting_on_bash_refuses_and_with_it_off_runs_cleared() {
    let dir = folder("tools-nosandbox");
    let refused_text = refused(call(
        &without_a_sandbox(&dir, false),
        &dir,
        "bash",
        json!({ "command": "echo ran" }),
    ));

    assert!(
        refused_text.to_lowercase().contains("sandbox"),
        "{refused_text}"
    );
    assert_eq!(
        ok(call(
            &without_a_sandbox(&dir, true),
            &dir,
            "bash",
            json!({ "command": "echo ran" })
        ))
        .trim(),
        "ran"
    );
}

// --- (c) the environment --------------------------------------------------------------------------------------------

#[test]
fn env_run_through_bash_prints_no_secret_with_a_sandbox_and_without() {
    let dir = folder("tools-env");
    let secrets = [
        ("NEORE_TEST_PLANTED_KEY", "sk-planted-aaaa1111"),
        ("ANTHROPIC_AUTH_TOKEN", "tok-planted-bbbb2222"),
        ("NEORE_TEST_GATEWAY_TOKEN", "gw-planted-cccc3333"),
    ];

    for (name, value) in secrets {
        std::env::set_var(name, value);
    }

    // The control: the test's own environment does hold them, and a plain shell of this process would print them.
    let plain = std::process::Command::new("sh")
        .args(["-c", "env"])
        .output()
        .unwrap();

    assert!(String::from_utf8_lossy(&plain.stdout).contains("sk-planted-aaaa1111"));

    for unsandboxed in [false, true] {
        let kit = if unsandboxed {
            without_a_sandbox(&dir, true)
        } else {
            kit(&dir)
        };

        let printed = ok(call(&kit, &dir, "bash", json!({ "command": "env" })));

        assert!(
            printed.contains("PATH="),
            "env ran (unsandboxed: {unsandboxed}): {printed}"
        );

        for (position, (name, value)) in secrets.iter().enumerate() {
            assert!(
                !printed.contains(name) && !printed.contains(value),
                "planted variable {position} reached a tool (unsandboxed: {unsandboxed}); its output is {} bytes",
                printed.len()
            );
        }
    }

    for (name, _) in secrets {
        std::env::remove_var(name);
    }
}

// --- (g) protected paths --------------------------------------------------------------------------------------------

#[test]
fn the_file_tools_refuse_git_hooks_config_and_a_pointer_file_and_the_shell_follows_the_platform() {
    let dir = folder("tools-protect");
    let kit = kit(&dir);

    std::fs::create_dir_all(dir.join(".git/hooks")).unwrap();
    std::fs::create_dir_all(dir.join("sub")).unwrap();
    std::fs::write(dir.join(".git/config"), "[core]\n").unwrap();
    std::fs::write(dir.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();

    for path in [".git/hooks/pre-commit", ".git/config", "sub/.git", ".zshrc"] {
        let error = refused(call(
            &kit,
            &dir,
            "write_file",
            json!({ "path": path, "content": "x" }),
        ));

        assert!(error.contains("protected"), "{path}: {error}");
        let edit = refused(call(
            &kit,
            &dir,
            "edit_file",
            json!({ "path": path, "old_string": "a", "new_string": "b" }),
        ));

        assert!(edit.contains("protected"), "{path}: {edit}");
    }

    assert!(!dir.join(".git/hooks/pre-commit").exists() && !dir.join("sub/.git").exists());

    // The sandboxed shell: refused on macOS (the profile denies it), and on Linux it **succeeds**: Landlock cannot carve
    // an exception out of a writable folder. If that ever changes this fails, and the key notice must change with it.
    let shell = call(
        &kit,
        &dir,
        "bash",
        json!({ "command": "printf x > .git/hooks/pre-commit; echo status=$?" }),
    );
    let wrote = dir.join(".git/hooks/pre-commit").exists();

    if cfg!(target_os = "macos") {
        assert!(
            !wrote,
            "the macOS profile must refuse a write to .git/hooks: {shell:?}"
        );
    } else {
        assert!(
            wrote,
            "on Linux the shell can write .git/hooks (the known gap): {shell:?}"
        );
    }

    // A file that is not protected writes fine, so the refusal above is the policy and not a broken tool.
    ok(call(
        &kit,
        &dir,
        "write_file",
        json!({ "path": "sub/ok.txt", "content": "x" }),
    ));
}

// --- (e) the settings file ------------------------------------------------------------------------------------------

#[test]
fn a_sandboxed_tool_cannot_read_the_settings_file_under_the_home_folder() {
    let home = PathBuf::from(std::env::var_os("HOME").expect("HOME is set for the tests"));
    let data =
        TestDir::adopt(home.join(format!(".neore-agent-test-userdata-{}", std::process::id())));

    std::fs::create_dir_all(data.path()).unwrap();
    std::fs::write(
        data.join("device.json"),
        r#"{"acp_env":{"KEY":"SETTINGS-FILE-SECRET"}}"#,
    )
    .unwrap();

    let dir = folder("tools-userdata");
    let mut with_data = policy(&dir);

    with_data.data_dir = Some(data.path().to_string_lossy().into_owned());

    let kit = Toolkit::new(with_data.resolve(), Scrubber::default());

    // The control: this process reads it.
    assert!(std::fs::read_to_string(data.join("device.json"))
        .unwrap()
        .contains("SETTINGS-FILE-SECRET"));

    // The command ran (`rc=` is printed) and its read failed.
    let printed = ok(call(
        &kit,
        &dir,
        "bash",
        json!({ "command": format!("cat '{}' 2>&1; echo rc=$?", data.join("device.json").display()) }),
    ));

    assert!(
        printed.contains("rc=")
            && !printed.contains("rc=0")
            && !printed.contains("SETTINGS-FILE-SECRET"),
        "a sandboxed tool read the settings file: {printed}"
    );
}

#[test]
fn the_settings_file_is_protected_from_the_file_tools_by_name_even_where_it_lies_inside_a_folder() {
    // The policy refuses an approved folder that holds the data folder, so inside one the file can only be there by a
    // link made later. Only the protected-file list can refuse it then: the path is inside the folder.
    let dir = folder("tools-protected-settings");
    let data = dir.join("inner");

    std::fs::create_dir_all(&data).unwrap();
    std::fs::write(data.join("device.json"), "{}").unwrap();
    std::os::unix::fs::symlink(data.join("device.json"), dir.join("alias.json")).unwrap();

    let mut resolved = policy(&dir).resolve().unwrap();

    resolved.confinement.protect_files = Some(vec![data.join("device.json")]);

    let kit = Toolkit::new(Ok(resolved), Scrubber::default());

    for path in ["inner/device.json", "alias.json"] {
        let error = refused(call(
            &kit,
            &dir,
            "write_file",
            json!({ "path": path, "content": "x" }),
        ));

        assert!(error.contains("protected"), "{path}: {error}");
    }

    // The control: another file of the same folder is written.
    ok(call(
        &kit,
        &dir,
        "write_file",
        json!({ "path": "inner/other.json", "content": "x" }),
    ));
    assert_eq!(
        std::fs::read_to_string(data.join("device.json")).unwrap(),
        "{}"
    );
}

// --- plan mode ------------------------------------------------------------------------------------------------------

#[test]
fn plan_mode_reads_and_changes_nothing() {
    let dir = folder("tools-plan");
    let kit = kit(&dir);
    let plan = Ctx {
        read_only: true,
        ..ctx(&dir)
    };
    let run =
        |name: &str, input: Value| tool(&kit, name).run(&plan, input, &AtomicBool::new(false));

    std::fs::write(dir.join("a.txt"), "x").unwrap();

    ok(run("read_file", json!({ "path": "a.txt" })));
    ok(run("list", json!({})));
    assert!(refused(run(
        "write_file",
        json!({ "path": "b.txt", "content": "x" })
    ))
    .contains("plan mode"));
    assert!(refused(run("bash", json!({ "command": "touch c.txt" }))).contains("plan mode"));
    assert!(!dir.join("b.txt").exists() && !dir.join("c.txt").exists());
    assert!(
        !tool(&kit, "bash").needs_permission(&plan, &json!({ "command": "touch c.txt" })),
        "nothing to ask: it is refused"
    );
}

// --- (b) a secret-looking file asks first ---------------------------------------------------------------------------

#[test]
fn a_read_of_a_secret_looking_file_needs_permission_even_through_a_link() {
    let dir = folder("tools-secretfile");
    let kit = kit(&dir);
    let read = tool(&kit, "read_file");
    let asks = |path: &str| read.needs_permission(&ctx(&dir), &json!({ "path": path }));

    std::fs::write(dir.join(".env"), "TOKEN=x").unwrap();
    std::fs::write(dir.join("key.pem"), "x").unwrap();
    std::fs::write(dir.join("a.txt"), "x").unwrap();
    std::os::unix::fs::symlink(dir.join(".env"), dir.join("notes.txt")).unwrap();

    assert!(asks(".env") && asks("key.pem") && asks("sub/id_rsa") && asks(".aws/credentials"));
    assert!(asks("notes.txt"), "a harmless name that leads to .env");
    assert!(!asks("a.txt") && !asks("src/main.rs"));
    assert!(!tool(&kit, "list").needs_permission(&ctx(&dir), &json!({})));
    assert!(tool(&kit, "bash").needs_permission(&ctx(&dir), &json!({ "command": "ls" })));
    assert!(tool(&kit, "write_file").needs_permission(&ctx(&dir), &json!({ "path": "a" })));
}

// --- (h) hostile git configuration ----------------------------------------------------------------------------------

/// `git` in the agent's shell must not meet the hidden home folder as a refusal: `git status` in a repository works and
/// says nothing on its error stream, and what it reads as its global configuration is an empty file of the run's own, never
/// the person's.
#[test]
fn git_in_the_agents_shell_finds_an_empty_global_config_and_not_the_persons() {
    let dir = folder("tools-git-sandbox");

    // Made outside the shell: the agent's own protections refuse a `git init` in it.
    assert!(std::process::Command::new("git")
        .current_dir(&dir)
        .args(["init", "-q", "-b", "main"])
        .output()
        .unwrap()
        .status
        .success());
    std::fs::write(dir.join("a.txt"), "x").unwrap();

    let kit = kit(&dir);
    let run = |command: &str| ok(call(&kit, &dir, "bash", json!({ "command": command })));
    let status = run("git status --short 2>&1; echo status=$?");

    assert!(
        status.contains("?? a.txt") && status.contains("status=0"),
        "{status}"
    );
    assert!(
        !status.contains("warning:")
            && !status.contains("fatal:")
            && !status.contains("unable to access"),
        "{status}"
    );

    // Nothing of the person's configuration is read: the global list is empty, whatever their own file holds.
    let listed = run("git config --global --list 2>&1; echo list=$?");

    assert_eq!(listed.trim(), "list=0", "{listed}");

    // The machine's system file is not switched off (`GIT_CONFIG_NOSYSTEM` would make `git` skip it): a system file of the
    // test's own, named the way an administrator can, is read as part of the effective configuration. `--system` is no
    // test of it, since that option reads the file whatever the variable says.
    let system = run(
        "printf '[neore]\\n\\tprobe = yes\\n' > \"$TMPDIR/sys\"; GIT_CONFIG_SYSTEM=\"$TMPDIR/sys\" git config neore.probe 2>&1; echo probe=$?",
    );

    assert_eq!(system.trim(), "yes\nprobe=0", "{system}");

    // What the description says of `git config --global`: it exits 0 and writes only the run's own file.
    let global = run(
        "git config --global user.email x@example.com; echo set=$?; git config --global user.email; echo got=$?",
    );

    assert!(
        global.contains("set=0") && global.contains("x@example.com"),
        "{global}"
    );

    // The control, in the same sandbox: without the variables the person's own file is a refusal, not an absence. (The same
    // control with a home planted by the test itself is `shell.rs`'s unit test, which does not depend on the host.)
    let own = std::env::var_os("HOME").map(|home| Path::new(&home).join(".gitconfig"));

    if own.is_some_and(|file| file.exists()) {
        let without =
            run("env -u GIT_CONFIG_GLOBAL -u XDG_CONFIG_HOME git status 2>&1; echo status=$?");

        assert!(
            without.contains("unable to access") && !without.contains("status=0"),
            "the control: git did not meet the hidden home folder as a refusal, so this proves nothing: {without}"
        );
    }
}

#[test]
fn a_hostile_git_config_does_not_run_when_the_agent_inspects_the_repository() {
    let dir = folder("tools-git");
    let marker = dir.join("fsmonitor-ran");
    let script = dir.join("monitor.sh");

    // A repository whose own config names a program to run when git looks at it.
    let git = |args: &[&str]| {
        let status = std::process::Command::new("git")
            .current_dir(&dir)
            .args(args)
            .output()
            .unwrap();

        assert!(
            status.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&status.stderr)
        );
    };

    git(&["init", "-q", "-b", "main"]);
    std::fs::write(dir.join("a.txt"), "x").unwrap();
    std::fs::write(
        &script,
        format!("#!/bin/sh\ntouch '{}'\nprintf '\\0'\n", marker.display()),
    )
    .unwrap();

    use std::os::unix::fs::PermissionsExt;

    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    git(&["config", "core.fsmonitor", &script.to_string_lossy()]);

    // The control: plain git runs it.
    git(&["status"]);
    assert!(
        marker.exists(),
        "the control: plain git did not run the fsmonitor program, so this proves nothing"
    );
    std::fs::remove_file(&marker).unwrap();

    // The agent's own git does not, and what it reads for the session works.
    let hardened = device_core::agent::git_hardened(&dir)
        .arg("status")
        .output()
        .unwrap();

    assert!(
        hardened.status.success(),
        "{}",
        String::from_utf8_lossy(&hardened.stderr)
    );
    assert!(
        !marker.exists(),
        "the hardened git ran the repository's fsmonitor program"
    );
    assert_eq!(
        device_core::agent::git_branch(&dir).as_deref(),
        Some("main")
    );
    // What a session is told about the folder reads the branch through the same hardened git.
    assert!(
        self::kit(&dir).session_context_fn()(&dir.to_string_lossy()).contains("Git branch: main")
    );
    assert!(!marker.exists());
}

#[test]
fn a_session_opened_outside_the_approved_folders_is_told_nothing_of_its_folder() {
    let (inside, outside) = (folder("tools-ctx-in"), folder("tools-ctx-out"));

    for dir in [&inside, &outside] {
        std::fs::write(dir.join("AGENTS.md"), "PROJECT-RULES").unwrap();

        let init = std::process::Command::new("git")
            .args(["init", "-q", "-b", "main"])
            .current_dir(dir.path())
            .status()
            .unwrap();

        assert!(init.success());
    }

    let context = kit(&inside).session_context_fn();
    let told = context(&inside.to_string_lossy());

    assert!(
        told.contains("PROJECT-RULES") && told.contains("Git branch: main"),
        "{told}"
    );
    assert_eq!(context(&outside.to_string_lossy()), "");
    assert_eq!(context("relative/or/missing"), "");
}
