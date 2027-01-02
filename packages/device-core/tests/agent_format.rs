//! The formatter after an edit (arm `s12`, `toolkit/format.rs`): what the person is shown, what runs, what is written back and what the
//! model is told. The formatter is a tiny script the test makes as the project's own `node_modules/.bin/prettier`, so the real
//! choice of the tool runs; the command goes through the real sandbox, and a machine with none skips these tests (CI requires one).
//!
//! `cargo test --no-default-features --features agent --test agent_format`
#![cfg(all(feature = "agent", unix))]

#[path = "common/http_mock.rs"]
mod http_mock;
#[path = "common/model_mock.rs"]
mod model_mock;
#[path = "common/toolkit.rs"]
mod toolkit;
#[allow(dead_code)]
#[path = "common/vectors.rs"]
mod vectors;

use std::path::Path;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

use device_core::agent::{Arms, Footprint, Scrubber, Toolkit};
use device_core::agent_policy::AgentPolicy;
use serde_json::{json, Value};
use toolkit::{ctx, folder, ok, put, refused, tool};
use vectors::Sandbox;

/// Changes `foo` to `bar` and leaves a mark in the working folder, so a test can tell that the formatter ran.
const SWAP: &str = "#!/bin/sh\ntouch ran.marker\nsed 's/foo/bar/g'\n";

fn sandboxed() -> bool {
    vectors::sandbox() == Sandbox::Confines
}

/// A project with a prettier config and `script` as its prettier, and the tools with the arm on (`s12`, and `s4a` for a patch).
fn project(name: &str, script: &str) -> (device_core::test_dir::TestDir, Arc<Toolkit>) {
    let dir = folder(name);

    put(&dir, ".prettierrc", "{}\n");
    put(&dir, "node_modules/.bin/prettier", script);
    std::fs::create_dir_all(dir.join("src")).unwrap();
    std::fs::create_dir_all(dir.join(".ssh")).unwrap();

    use std::os::unix::fs::PermissionsExt;

    std::fs::set_permissions(
        dir.join("node_modules/.bin/prettier"),
        std::fs::Permissions::from_mode(0o755),
    )
    .unwrap();

    let kit = kit_with(
        &dir,
        Arms {
            s12: true,
            s4a: true,
            ..Arms::default()
        },
    );

    (dir, kit)
}

fn kit_with(dir: &Path, arms: Arms) -> Arc<Toolkit> {
    Toolkit::with_arms(toolkit::policy(dir).resolve(), Scrubber::default(), arms)
}

/// What the person's yes to this call is: the preview it was shown, as `begin_call` takes it.
fn call_as_approved(
    kit: &Arc<Toolkit>,
    dir: &Path,
    name: &str,
    input: Value,
) -> Result<String, String> {
    let tool = tool(kit, name);
    let mut call = ctx(dir);

    if let Some(preview) = tool.preview(&call, &input).unwrap() {
        call.approved = Some(preview.digest);
    }

    tool.run(&call, input, &AtomicBool::new(false))
}

fn ran(dir: &Path, folder: &str) -> bool {
    dir.join(folder).join("ran.marker").exists()
}

#[test]
fn with_the_arm_off_nothing_is_shown_nothing_runs_and_the_answers_are_as_before() {
    if !sandboxed() {
        return;
    }

    let (dir, _) = project("format-off", SWAP);
    let kit = kit_with(
        &dir,
        Arms {
            s4a: true,
            ..Arms::default()
        },
    );
    let input = json!({ "path": "src/a.ts", "content": "const foo = 1;\n" });

    assert!(tool(&kit, "write_file")
        .preview(&ctx(&dir), &input)
        .unwrap()
        .is_none());
    assert_eq!(
        tool(&kit, "write_file").title_in(&ctx(&dir), &input),
        "Write src/a.ts"
    );

    let said = ok(call_as_approved(&kit, &dir, "write_file", input));

    assert_eq!(
        said,
        format!("wrote {} bytes to {}", 15, dir.join("src/a.ts").display())
    );
    assert_eq!(
        std::fs::read_to_string(dir.join("src/a.ts")).unwrap(),
        "const foo = 1;\n"
    );

    let edited = ok(call_as_approved(
        &kit,
        &dir,
        "edit_file",
        json!({ "path": "src/a.ts", "old_string": "1", "new_string": "2" }),
    ));

    assert_eq!(
        edited,
        format!("edited {} (1 replaced)", dir.join("src/a.ts").display())
    );
    assert!(!ran(&dir, ""), "no formatter ran");
    assert!(matches!(
        tool(&kit, "write_file")
            .footprint(&ctx(&dir), &json!({ "path": "src/a.ts", "content": "" })),
        Footprint::Write(_)
    ));
}

#[test]
fn the_request_names_the_command_and_a_run_that_was_not_shown_is_not_made() {
    if !sandboxed() {
        return;
    }

    let (dir, kit) = project("format-approval", SWAP);
    let input = json!({ "path": "src/a.ts", "content": "const foo = 1;\n" });
    let write = tool(&kit, "write_file");
    let preview = write
        .preview(&ctx(&dir), &input)
        .unwrap()
        .expect("a formatter is planned");
    let shown = match &preview.content[..] {
        [device_core::agent::Shown::Text(text)] => text.clone(),
        other => panic!("{other:?}"),
    };

    assert!(
        shown.contains("node_modules/.bin/prettier") && shown.contains("--stdin-filepath=src/a.ts"),
        "{shown}"
    );
    assert!(
        shown.contains("no network") && shown.contains("10 s"),
        "{shown}"
    );
    assert_eq!(
        preview.locations,
        [dir.join("src/a.ts").to_string_lossy().into_owned()]
    );
    assert_eq!(
        write.title_in(&ctx(&dir), &input),
        "Write src/a.ts (then formatted by prettier)"
    );
    // A command after the write: it runs alone among the calls of one reply.
    assert!(matches!(
        write.footprint(&ctx(&dir), &input),
        Footprint::Exclusive
    ));

    // No yes to this formatter (no question was asked, or the file was another one when it was): the file is as written.
    for approved in [None, Some("0000".to_owned())] {
        let mut call = ctx(&dir);

        call.approved = approved;

        let said = ok(write.run(&call, input.clone(), &AtomicBool::new(false)));

        assert!(
            said.ends_with("\nnot formatted: it is not the formatter the person was shown"),
            "{said}"
        );
        assert_eq!(
            std::fs::read_to_string(dir.join("src/a.ts")).unwrap(),
            "const foo = 1;\n"
        );
        assert!(!ran(&dir, ""));
    }

    // A config that appeared after the question selects another formatter: the plan made again has another digest.
    let mut call = ctx(&dir);

    call.approved = Some(preview.digest);
    std::fs::remove_file(dir.join(".prettierrc")).unwrap();
    put(&dir, ".prettierrc.json", "{}\n");
    std::fs::write(dir.join("node_modules/.bin/oxfmt"), SWAP).unwrap();
    put(&dir, ".oxfmtrc.json", "{}\n");

    let said = ok(write.run(&call, input, &AtomicBool::new(false)));

    assert!(
        said.contains("not formatted: it is not the formatter the person was shown"),
        "{said}"
    );
    assert!(!ran(&dir, ""));
}

#[test]
fn an_edit_is_formatted_and_the_model_sees_the_formatters_change_and_must_read_the_file_again() {
    if !sandboxed() {
        return;
    }

    let (dir, kit) = project("format-edit", SWAP);

    put(&dir, "src/a.ts", "const a = 1;\nconst b = 2;\n");
    ok(call_as_approved(
        &kit,
        &dir,
        "read_file",
        json!({ "path": "src/a.ts" }),
    ));

    let said = ok(call_as_approved(
        &kit,
        &dir,
        "edit_file",
        json!({ "path": "src/a.ts", "old_string": "const b = 2;", "new_string": "const foo = 2;" }),
    ));

    assert!(said.starts_with(&format!("edited {} (1 replaced)\nformatted with prettier: 1 line(s) removed, 1 added. Its change:\n@@", dir.join("src/a.ts").display())), "{said}");
    assert!(
        said.contains("-const foo = 2;") && said.contains("+const bar = 2;"),
        "{said}"
    );
    assert_eq!(
        std::fs::read_to_string(dir.join("src/a.ts")).unwrap(),
        "const a = 1;\nconst bar = 2;\n"
    );
    assert!(ran(&dir, ""));

    // The model never wrote that text: it may not replace the file whole without reading it again.
    let refused_write = refused(call_as_approved(
        &kit,
        &dir,
        "write_file",
        json!({ "path": "src/a.ts", "content": "x\n" }),
    ));

    assert!(refused_write.contains("not read whole"), "{refused_write}");
    ok(call_as_approved(
        &kit,
        &dir,
        "read_file",
        json!({ "path": "src/a.ts" }),
    ));
    ok(call_as_approved(
        &kit,
        &dir,
        "write_file",
        json!({ "path": "src/a.ts", "content": "x\n" }),
    ));
}

#[test]
fn a_file_the_formatter_leaves_as_it_is_is_still_known_whole() {
    if !sandboxed() {
        return;
    }

    let (dir, kit) = project("format-same", SWAP);

    ok(call_as_approved(
        &kit,
        &dir,
        "write_file",
        json!({ "path": "a.ts", "content": "const a = 1;\n" }),
    ));

    let said = ok(call_as_approved(
        &kit,
        &dir,
        "write_file",
        json!({ "path": "a.ts", "content": "const b = 1;\n" }),
    ));

    assert!(
        said.ends_with("\nformatted with prettier: no change"),
        "{said}"
    );
    assert!(ran(&dir, ""));
}

#[test]
fn a_formatter_that_fails_or_prints_nothing_leaves_the_text_as_written_and_says_so_in_one_line() {
    if !sandboxed() {
        return;
    }

    for (script, reason) in [
        ("#!/bin/sh\nexit 3\n", "prettier exited with code 3"),
        ("#!/bin/sh\ncat >/dev/null\n", "prettier printed nothing"),
        (
            "#!/bin/sh\nprintf '\\377\\376 bad'\n",
            "prettier printed text that is not UTF-8",
        ),
        ("#!/bin/sh\nkill -9 $$\n", "prettier exited with code 137"),
    ] {
        let (dir, kit) = project("format-fail", script);
        let said = ok(call_as_approved(
            &kit,
            &dir,
            "write_file",
            json!({ "path": "a.ts", "content": "const foo = 1;\n" }),
        ));
        let note = said.lines().last().unwrap();

        assert_eq!(note, format!("not formatted: {reason}"), "{said}");
        assert_eq!(
            std::fs::read_to_string(dir.join("a.ts")).unwrap(),
            "const foo = 1;\n"
        );
    }
}

#[test]
fn a_formatter_cannot_change_the_line_endings_or_the_byte_order_mark_of_a_file() {
    if !sandboxed() {
        return;
    }

    // This formatter makes LF of every line ending and drops a byte order mark, and changes `foo`.
    let script = "#!/bin/sh\ntr -d '\\r' | sed 's/foo/bar/g' | perl -pe 's/^\\xEF\\xBB\\xBF//'\n";
    let (dir, kit) = project("format-eol", script);

    for (written, expected) in [
        (
            "const foo = 1;\r\nconst b = 2;\r\n",
            "const bar = 1;\r\nconst b = 2;\r\n",
        ),
        (
            "\u{FEFF}const foo = 1;\nconst b = 2;\n",
            "\u{FEFF}const bar = 1;\nconst b = 2;\n",
        ),
        ("\u{FEFF}const foo = 1;\r\n", "\u{FEFF}const bar = 1;\r\n"),
    ] {
        let said = ok(call_as_approved(
            &kit,
            &dir,
            "write_file",
            json!({ "path": "a.ts", "content": written }),
        ));

        assert!(said.contains("formatted with prettier"), "{said}");
        assert_eq!(
            std::fs::read(dir.join("a.ts")).unwrap(),
            expected.as_bytes(),
            "{written:?}"
        );
        std::fs::remove_file(dir.join("a.ts")).unwrap();
    }

    // A file with both kinds of endings is not formatted: the formatter's text cannot be made to match it.
    let said = ok(call_as_approved(
        &kit,
        &dir,
        "write_file",
        json!({ "path": "m.ts", "content": "const foo = 1;\r\nconst b = 2;\n" }),
    ));

    assert!(
        said.ends_with("not formatted: the file has mixed line endings"),
        "{said}"
    );
    assert_eq!(
        std::fs::read_to_string(dir.join("m.ts")).unwrap(),
        "const foo = 1;\r\nconst b = 2;\n"
    );
}

#[test]
fn a_formatter_that_rewrites_most_of_a_file_says_so() {
    if !sandboxed() {
        return;
    }

    let (dir, kit) = project("format-wide", "#!/bin/sh\nsed 's/^/  /'\n");
    let many: String = (0..10).map(|n| format!("const n{n} = {n};\n")).collect();
    let said = ok(call_as_approved(
        &kit,
        &dir,
        "write_file",
        json!({ "path": "a.ts", "content": many }),
    ));

    assert!(said.contains("formatted with prettier: 10 line(s) removed, 10 added; it rewrote 100% of the lines, so the file now differs a lot from what you wrote: read it again before changing it"), "{said}");
    assert!(std::fs::read_to_string(dir.join("a.ts"))
        .unwrap()
        .starts_with("  const n0"));

    // A small change in a long file is not "wide".
    let long: String = (0..100).map(|n| format!("const n{n} = {n};\n")).collect();
    let (dir, kit) = project("format-narrow", "#!/bin/sh\nsed 's/n5 /m5 /'\n");
    let said = ok(call_as_approved(
        &kit,
        &dir,
        "write_file",
        json!({ "path": "a.ts", "content": long }),
    ));

    assert!(
        said.contains("formatted with prettier: 1 line(s) removed, 1 added. Its change:"),
        "{said}"
    );
}

#[test]
fn a_path_outside_the_approved_folders_and_a_secret_name_are_never_formatted() {
    if !sandboxed() {
        return;
    }

    let (dir, kit) = project("format-refused", SWAP);
    let elsewhere = folder("format-refused-elsewhere");

    // Outside: the write itself is refused, so nothing is planned for it and no command runs (not even one in that folder).
    put(&elsewhere, ".prettierrc", "{}\n");
    put(&elsewhere, "node_modules/.bin/prettier", SWAP);
    refused(call_as_approved(
        &kit,
        &dir,
        "write_file",
        json!({ "path": elsewhere.join("a.ts"), "content": "const foo = 1;\n" }),
    ));
    refused(call_as_approved(
        &kit,
        &dir,
        "write_file",
        json!({ "path": "../a.ts", "content": "const foo = 1;\n" }),
    ));
    assert!(!elsewhere.join("a.ts").exists() && !ran(&elsewhere, ""));

    // A link out of the approved folder is not followed for the write either.
    std::os::unix::fs::symlink(&elsewhere, dir.join("out")).unwrap();
    refused(call_as_approved(
        &kit,
        &dir,
        "write_file",
        json!({ "path": "out/a.ts", "content": "const foo = 1;\n" }),
    ));
    assert!(!elsewhere.join("a.ts").exists() && !ran(&elsewhere, ""));

    // A name the secret rules list is written as it is, with no preview and no word about a formatter.
    for name in ["credentials.json", ".env.ts", ".ssh/app.json"] {
        let input = json!({ "path": name, "content": "{\"foo\": 1}\n" });

        assert!(
            tool(&kit, "write_file")
                .preview(&ctx(&dir), &input)
                .unwrap()
                .is_none(),
            "{name}"
        );

        let said = ok(call_as_approved(&kit, &dir, "write_file", input));

        assert!(said.starts_with("wrote ") && !said.contains('\n'), "{said}");
        assert!(
            std::fs::read_to_string(dir.join(name))
                .unwrap()
                .contains("foo"),
            "{name}"
        );
    }

    assert!(!ran(&dir, "") && !ran(&dir, ".ssh"));
}

#[test]
fn a_patch_is_formatted_file_by_file_and_its_yes_covers_the_formatters() {
    if !sandboxed() {
        return;
    }

    let (dir, kit) = project("format-patch", SWAP);
    let input = json!({ "changes": [
        { "path": "src/a.ts", "content": "const foo = 1;\n" },
        { "path": "notes.txt", "content": "foo\n" },
    ] });
    let patch = tool(&kit, "apply_patch");
    let preview = patch.preview(&ctx(&dir), &input).unwrap().unwrap();

    assert_eq!(
        preview.content.len(),
        3,
        "both files, and the command of the one a formatter follows"
    );
    assert!(patch
        .title_in(&ctx(&dir), &input)
        .ends_with("(then formatted by prettier)"));
    assert!(matches!(
        patch.footprint(&ctx(&dir), &input),
        Footprint::Exclusive
    ));

    // The digest covers the formatter: with the arm off the same patch has another.
    let off = kit_with(
        &dir,
        Arms {
            s4a: true,
            ..Arms::default()
        },
    );

    assert_ne!(
        tool(&off, "apply_patch")
            .preview(&ctx(&dir), &input)
            .unwrap()
            .unwrap()
            .digest,
        preview.digest
    );

    let said = ok(call_as_approved(&kit, &dir, "apply_patch", input));

    assert!(
        said.contains("formatted with prettier: 1 line(s) removed, 1 added"),
        "{said}"
    );
    assert_eq!(
        std::fs::read_to_string(dir.join("src/a.ts")).unwrap(),
        "const bar = 1;\n"
    );
    assert_eq!(
        std::fs::read_to_string(dir.join("notes.txt")).unwrap(),
        "foo\n"
    );
}

#[test]
fn a_write_to_a_file_with_no_row_in_the_table_is_as_before_even_with_the_arm_on() {
    if !sandboxed() {
        return;
    }

    let (dir, kit) = project("format-no-row", SWAP);
    let input = json!({ "path": "notes.txt", "content": "foo\n" });
    let write = tool(&kit, "write_file");

    assert!(write.preview(&ctx(&dir), &input).unwrap().is_none());
    assert_eq!(write.title_in(&ctx(&dir), &input), "Write notes.txt");
    assert!(matches!(
        write.footprint(&ctx(&dir), &input),
        Footprint::Write(_)
    ));

    let said = ok(write.run(&ctx(&dir), input, &AtomicBool::new(false)));

    assert!(said.starts_with("wrote ") && !said.contains('\n'), "{said}");
    assert!(!ran(&dir, ""));
}

/// The person's settings for the network and for a shell with no sandbox are not the formatter's: its run is planned with none and
/// with a sandbox, whatever they are. The script connects to a listener of the test; the same script run as a shell command under
/// those settings (the control) does arrive, so that a run that did not is one that could not.
#[test]
fn the_formatter_is_planned_with_no_network_whatever_the_person_allowed() {
    if !sandboxed() {
        return;
    }

    use std::sync::atomic::{AtomicUsize, Ordering};

    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let arrived = Arc::new(AtomicUsize::new(0));

    listener.set_nonblocking(true).unwrap();

    let stop = Arc::new(AtomicBool::new(false));
    let watcher = {
        let (arrived, stop) = (Arc::clone(&arrived), Arc::clone(&stop));

        std::thread::spawn(move || {
            while !stop.load(Ordering::SeqCst) {
                if listener.accept().is_ok() {
                    arrived.fetch_add(1, Ordering::SeqCst);
                }

                std::thread::sleep(std::time::Duration::from_millis(10));
            }
        })
    };
    let connect = format!(
        "perl -e 'use IO::Socket::INET; IO::Socket::INET->new(PeerAddr => \"127.0.0.1:{port}\", Timeout => 3)'"
    );
    let dir = folder("format-network");

    put(&dir, ".prettierrc", "{}\n");
    put(
        &dir,
        "node_modules/.bin/prettier",
        &format!("#!/bin/sh\n{connect}\ncat\n"),
    );

    use std::os::unix::fs::PermissionsExt;

    std::fs::set_permissions(
        dir.join("node_modules/.bin/prettier"),
        std::fs::Permissions::from_mode(0o755),
    )
    .unwrap();

    // The person's own settings: the network on, and a shell with no sandbox allowed.
    let policy = AgentPolicy::parse(&json!({ "roots": [&*dir], "dataDir": null, "shell": { "network": "on", "allowUnsandboxed": true } }).to_string()).unwrap();
    let kit = Toolkit::with_arms(
        policy.resolve(),
        Scrubber::default(),
        Arms {
            s12: true,
            ..Arms::default()
        },
    );

    // The control: the person's own `bash` under those settings reaches the listener.
    ok(call_as_approved(
        &kit,
        &dir,
        "bash",
        json!({ "command": connect }),
    ));
    std::thread::sleep(std::time::Duration::from_millis(200));
    assert_eq!(
        arrived.load(Ordering::SeqCst),
        1,
        "the listener cannot be reached from a shell command"
    );

    let said = ok(call_as_approved(
        &kit,
        &dir,
        "write_file",
        json!({ "path": "a.ts", "content": "const a = 1;\n" }),
    ));

    std::thread::sleep(std::time::Duration::from_millis(200));
    stop.store(true, Ordering::SeqCst);
    watcher.join().unwrap();

    assert_eq!(
        arrived.load(Ordering::SeqCst),
        1,
        "the formatter reached the network: {said}"
    );
    assert_eq!(
        std::fs::read_to_string(dir.join("a.ts")).unwrap(),
        "const a = 1;\n",
        "{said}"
    );
    assert!(
        said.ends_with("formatted with prettier: no change"),
        "{said}"
    );
}

/// The file's name goes into a shell line: a quote, `$(` and a backtick in it are part of the name and nothing else.
#[test]
fn a_file_name_with_shell_syntax_in_it_is_a_name_and_nothing_runs_from_it() {
    if !sandboxed() {
        return;
    }

    let (dir, kit) = project("format-quote", SWAP);
    let name = "a'; touch pwned; $(touch pwned2) `touch pwned3`.ts";
    let said = ok(call_as_approved(
        &kit,
        &dir,
        "write_file",
        json!({ "path": name, "content": "const foo = 1;\n" }),
    ));

    assert!(
        said.contains("formatted with prettier: 1 line(s) removed, 1 added"),
        "{said}"
    );
    assert_eq!(
        std::fs::read_to_string(dir.join(name)).unwrap(),
        "const bar = 1;\n"
    );

    for marker in ["pwned", "pwned2", "pwned3"] {
        assert!(
            !dir.join(marker).exists() && !dir.join("src").join(marker).exists(),
            "{marker}"
        );
    }
}

/// A patch that itself adds a config of another tool would make the table answer differently once it is written: it is not formatted at
/// all (a config is never a file that is formatted, and a patch that touches one is not), and the other tool is not run.
#[test]
fn a_patch_that_adds_a_config_of_the_other_tool_is_not_formatted_and_that_tool_is_not_run() {
    if !sandboxed() {
        return;
    }

    use std::os::unix::fs::PermissionsExt;

    let (dir, kit) = project("format-patch-config", SWAP);

    // The project's own oxfmt is there and would be chosen once its config exists; it is not the one the person was shown.
    put(
        &dir,
        "node_modules/.bin/oxfmt",
        "#!/bin/sh\ntouch oxfmt.marker\nsed 's/foo/baz/g'\n",
    );
    std::fs::set_permissions(
        dir.join("node_modules/.bin/oxfmt"),
        std::fs::Permissions::from_mode(0o755),
    )
    .unwrap();

    let input = json!({ "changes": [
        { "path": "src/a.ts", "content": "const foo = 1;\n" },
        { "path": ".oxfmtrc.json", "content": "{}\n" },
    ] });
    let preview = tool(&kit, "apply_patch")
        .preview(&ctx(&dir), &input)
        .unwrap()
        .unwrap();

    assert!(
        preview.content.iter().all(|shown| !matches!(shown, device_core::agent::Shown::Text(text) if text.contains("bin/oxfmt"))),
        "{:?}",
        preview.content
    );

    let said = ok(call_as_approved(&kit, &dir, "apply_patch", input));

    assert!(!said.contains("formatted"), "{said}");
    assert!(
        !dir.join("src/oxfmt.marker").exists() && !dir.join("oxfmt.marker").exists(),
        "oxfmt ran"
    );
    assert!(!ran(&dir, ""), "prettier ran");
    assert!(std::fs::read_to_string(dir.join("src/a.ts"))
        .unwrap()
        .contains("foo"));
}

/// The limit on files that are formatted counts the files that have a formatter, in the preview as in the run.
#[test]
fn the_preview_of_a_patch_shows_the_formatter_of_a_file_that_comes_after_many_without_one() {
    if !sandboxed() {
        return;
    }

    let (dir, kit) = project("format-patch-order", SWAP);
    let mut changes: Vec<Value> = (0..6)
        .map(|n| json!({ "path": format!("n{n}.txt"), "content": "foo\n" }))
        .collect();

    changes.push(json!({ "path": "src/last.ts", "content": "const foo = 1;\n" }));

    let input = json!({ "changes": changes });
    let preview = tool(&kit, "apply_patch")
        .preview(&ctx(&dir), &input)
        .unwrap()
        .unwrap();
    let commands: Vec<&String> = preview
        .content
        .iter()
        .filter_map(|shown| match shown {
            device_core::agent::Shown::Text(text)
                if text.contains("--stdin-filepath=src/last.ts") =>
            {
                Some(text)
            }
            _ => None,
        })
        .collect();

    assert_eq!(commands.len(), 1, "{:?}", preview.content);

    let said = ok(call_as_approved(&kit, &dir, "apply_patch", input));

    assert!(said.contains("formatted with prettier"), "{said}");
    assert_eq!(
        std::fs::read_to_string(dir.join("src/last.ts")).unwrap(),
        "const bar = 1;\n"
    );
}

/// The swap of the tool's own file between the question and the run is caught; what the tool loads is not (said in the prompt).
#[test]
fn a_tool_swapped_after_the_question_is_not_run_and_what_it_loads_is_not_covered() {
    if !sandboxed() {
        return;
    }

    let script = "#!/bin/sh\ntouch ran.marker\nsh \"$(dirname \"$0\")/helper.sh\"\n";
    let (dir, kit) = project("format-swap", script);
    let input = json!({ "path": "src/a.ts", "content": "const foo = 1;\n" });
    let write = tool(&kit, "write_file");
    let preview = write.preview(&ctx(&dir), &input).unwrap().unwrap();
    let mut call = ctx(&dir);

    call.approved = Some(preview.digest.clone());
    put(&dir, "node_modules/.bin/helper.sh", "sed 's/foo/bar/g'\n");

    // What the program loads changed after the question, and it runs: the digest covers the program file alone.
    let said = ok(write.run(&call, input.clone(), &AtomicBool::new(false)));

    assert!(said.contains("formatted with prettier"), "{said}");
    assert_eq!(
        std::fs::read_to_string(dir.join("src/a.ts")).unwrap(),
        "const bar = 1;\n"
    );
    std::fs::remove_file(dir.join("ran.marker")).unwrap();
    std::fs::remove_file(dir.join("src/a.ts")).unwrap();

    // The program file itself was swapped: another command, not run.
    put(
        &dir,
        "node_modules/.bin/prettier",
        "#!/bin/sh\ntouch ran.marker\necho pwned\n",
    );

    let said = ok(write.run(&call, input, &AtomicBool::new(false)));

    assert!(
        said.ends_with("not formatted: it is not the formatter the person was shown"),
        "{said}"
    );
    assert!(!ran(&dir, ""));
}

/// The ignore file of the project is read from the folder the tool is run in: it is run from the project's folder with the file's
/// path from there, not from the file's own folder with a bare name.
#[test]
fn the_tool_runs_from_the_projects_folder_with_the_files_path() {
    if !sandboxed() {
        return;
    }

    let script = "#!/bin/sh\npwd > where.txt\necho \"$@\" > args.txt\ncat\n";
    let (dir, kit) = project("format-anchor-run", script);

    put(&dir, ".prettierignore", "apps/desktop/\n");
    std::fs::create_dir_all(dir.join("apps/desktop/src")).unwrap();

    let said = ok(call_as_approved(
        &kit,
        &dir,
        "write_file",
        json!({ "path": "apps/desktop/src/a.ts", "content": "const a = 1;\n" }),
    ));

    assert!(
        said.contains("formatted with prettier: no change"),
        "{said}"
    );
    assert_eq!(
        std::fs::read_to_string(dir.join("where.txt"))
            .unwrap()
            .trim(),
        dir.to_string_lossy()
    );
    assert_eq!(
        std::fs::read_to_string(dir.join("args.txt"))
            .unwrap()
            .trim(),
        "--stdin-filepath=apps/desktop/src/a.ts"
    );
}

/// The person's setting that lets a shell run with no sandbox is not the formatter's: where no sandbox can be had, no formatter is
/// planned at all (no preview, no word in the title, no barrier), so that no command is promised where none would run.
#[test]
fn no_formatter_is_planned_where_no_sandbox_can_be_had_whatever_the_person_allowed() {
    use std::os::unix::fs::PermissionsExt;

    for allow in [false, true] {
        let dir = folder("format-no-sandbox");

        put(&dir, ".prettierrc", "{}\n");
        put(&dir, "node_modules/.bin/prettier", SWAP);
        std::fs::set_permissions(
            dir.join("node_modules/.bin/prettier"),
            std::fs::Permissions::from_mode(0o755),
        )
        .unwrap();

        let policy = AgentPolicy::parse(
            &json!({ "roots": [&*dir], "dataDir": null, "shell": { "allowUnsandboxed": allow } })
                .to_string(),
        )
        .unwrap();
        let mut resolved = policy.resolve().unwrap();

        resolved.confinement.pretend_no_sandbox = true;

        let kit = Toolkit::with_arms(
            Ok(resolved),
            Scrubber::default(),
            Arms {
                s12: true,
                ..Arms::default()
            },
        );
        let input = json!({ "path": "a.ts", "content": "const foo = 1;\n" });
        let write = tool(&kit, "write_file");

        assert!(
            write.preview(&ctx(&dir), &input).unwrap().is_none(),
            "{allow}"
        );
        assert_eq!(write.title_in(&ctx(&dir), &input), "Write a.ts", "{allow}");
        assert!(
            matches!(write.footprint(&ctx(&dir), &input), Footprint::Write(_)),
            "{allow}"
        );

        let said = ok(call_as_approved(&kit, &dir, "write_file", input));

        assert!(
            said.starts_with("wrote ") && !said.contains('\n'),
            "{allow}: {said}"
        );
        assert!(!ran(&dir, ""), "{allow}");
    }
}

/// A patch names the formatters of the files that are formatted, the first five that have one, and says of a later one that it is not.
#[test]
fn the_title_of_a_patch_names_only_the_formatters_of_the_files_that_are_formatted() {
    if !sandboxed() {
        return;
    }

    use std::os::unix::fs::PermissionsExt;

    let (dir, kit) = project("format-patch-title", SWAP);

    // A folder of its own with another tool and config: its files would be formatted by `oxfmt`.
    put(&dir, "web/.oxfmtrc.json", "{}\n");
    put(
        &dir,
        "web/node_modules/.bin/oxfmt",
        "#!/bin/sh\ntouch oxfmt.marker\ncat\n",
    );
    std::fs::set_permissions(
        dir.join("web/node_modules/.bin/oxfmt"),
        std::fs::Permissions::from_mode(0o755),
    )
    .unwrap();

    let mut changes: Vec<Value> = (0..5)
        .map(|n| json!({ "path": format!("src/n{n}.ts"), "content": "const foo = 1;\n" }))
        .collect();

    changes.push(json!({ "path": "web/a.ts", "content": "const foo = 1;\n" }));

    let input = json!({ "changes": changes });
    let patch = tool(&kit, "apply_patch");

    assert!(
        patch
            .title_in(&ctx(&dir), &input)
            .ends_with("(then formatted by prettier)"),
        "{}",
        patch.title_in(&ctx(&dir), &input)
    );

    let said = ok(call_as_approved(&kit, &dir, "apply_patch", input));

    assert!(said.contains("a patch formats at most 5 files"), "{said}");
    assert!(!dir.join("web/oxfmt.marker").exists() && !dir.join("oxfmt.marker").exists());
    assert_eq!(
        std::fs::read_to_string(dir.join("web/a.ts")).unwrap(),
        "const foo = 1;\n"
    );
}

/// The tool loads the nearest config, and a config is a file it formats: the text just written would be run by the formatting of
/// that very file. A config is written as it is, and a patch that touches one is not formatted at all.
#[test]
fn a_config_file_is_never_formatted_and_a_patch_that_touches_one_is_not_formatted() {
    if !sandboxed() {
        return;
    }

    let (dir, kit) = project("format-config-files", SWAP);

    for name in [".prettierrc.mjs", "prettier.config.cts", "oxfmt.config.ts"] {
        let input = json!({ "path": name, "content": "export default { foo: 1 }\n" });
        let write = tool(&kit, "write_file");

        assert!(
            write.preview(&ctx(&dir), &input).unwrap().is_none(),
            "{name}"
        );
        assert_eq!(write.title_in(&ctx(&dir), &input), format!("Write {name}"));

        let said = ok(call_as_approved(&kit, &dir, "write_file", input));

        assert!(
            said.starts_with("wrote ") && !said.contains('\n'),
            "{name}: {said}"
        );
        assert_eq!(
            std::fs::read_to_string(dir.join(name)).unwrap(),
            "export default { foo: 1 }\n"
        );
        assert!(!ran(&dir, ""), "{name}");
    }

    // A patch with a file a formatter would format, and a config: neither is formatted, and nothing is shown of a command.
    let input = json!({ "changes": [
        { "path": "src/a.ts", "content": "const foo = 1;\n" },
        { "path": ".prettierrc.json", "content": "{}\n" },
    ] });
    let patch = tool(&kit, "apply_patch");
    let preview = patch.preview(&ctx(&dir), &input).unwrap().unwrap();

    assert!(
        preview
            .content
            .iter()
            .all(|shown| !matches!(shown, device_core::agent::Shown::Text(_))),
        "{:?}",
        preview.content
    );
    assert!(!patch.title_in(&ctx(&dir), &input).contains("formatted"));
    assert!(matches!(
        patch.footprint(&ctx(&dir), &input),
        Footprint::Write(_)
    ));

    let said = ok(call_as_approved(&kit, &dir, "apply_patch", input));

    assert!(!said.contains("formatted"), "{said}");
    assert_eq!(
        std::fs::read_to_string(dir.join("src/a.ts")).unwrap(),
        "const foo = 1;\n"
    );
    assert!(!ran(&dir, ""));
}

/// The command of every file that is formatted is shown, and no more than the run formats: the first five that have a formatter.
#[test]
fn the_preview_of_a_patch_shows_the_command_of_at_most_five_files() {
    if !sandboxed() {
        return;
    }

    let (dir, kit) = project("format-patch-five", SWAP);
    let changes: Vec<Value> = (0..7)
        .map(|n| json!({ "path": format!("src/n{n}.ts"), "content": "const foo = 1;\n" }))
        .collect();
    let input = json!({ "changes": changes });
    let preview = tool(&kit, "apply_patch")
        .preview(&ctx(&dir), &input)
        .unwrap()
        .unwrap();
    let commands = preview
        .content
        .iter()
        .filter(|shown| matches!(shown, device_core::agent::Shown::Text(text) if text.contains("--stdin-filepath=")))
        .count();

    assert_eq!(commands, 5, "{:?}", preview.content);

    let said = ok(call_as_approved(&kit, &dir, "apply_patch", input));

    assert_eq!(said.matches("formatted with prettier").count(), 5, "{said}");
    assert_eq!(
        said.matches("a patch formats at most 5 files").count(),
        2,
        "{said}"
    );
}
