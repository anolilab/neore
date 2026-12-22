//! `apply_patch`, the first arm of the first-party agent's tools (`NEORE_AGENT_ARMS=s4a`): off unless switched on, all
//! or none, confined exactly as `write_file` and `edit_file` are, and shown to the person as the lines that change.
//!
//! `cargo test --no-default-features --features agent --test agent_patch`
#![cfg(all(feature = "agent", unix))]

#[path = "common/acp_client.rs"]
mod acp_client;
#[path = "common/http_mock.rs"]
mod http_mock;
#[path = "common/model_mock.rs"]
mod model_mock;
#[path = "common/toolkit.rs"]
mod toolkit;
#[path = "common/wait.rs"]
mod wait;

use std::path::Path;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

use acp_client::{stop_reason, Client};
use device_core::agent::{Arms, Ctx, Scrubber, Shown, Toolkit};
use device_core::test_dir::TestDir;
use model_mock::{a_text, a_tool, tool_results, Mock};
use serde_json::{json, Value};
use toolkit::{agent, ctx, folder, policy, refused, tool};

fn armed(root: &Path) -> Arc<Toolkit> {
    Toolkit::with_arms(
        policy(root).resolve(),
        Scrubber::default(),
        Arms {
            s4a: true,
            ..Arms::default()
        },
    )
}

fn patch(kit: &Arc<Toolkit>, ctx: &Ctx, input: Value) -> Result<String, String> {
    tool(kit, "apply_patch").run(ctx, input, &AtomicBool::new(false))
}

fn read(dir: &Path, name: &str) -> String {
    std::fs::read_to_string(dir.join(name)).unwrap()
}

// --- what it does -----------------------------------------------------------------------------------------------

#[test]
fn several_files_change_together_and_each_is_reported() {
    let dir = folder("patch-apply");
    let kit = armed(&dir);

    std::fs::write(dir.join("a.txt"), "\u{feff}one\r\ntwo\r\nthree\r\n").unwrap();
    std::fs::write(dir.join("b.txt"), "x = 1\ny = 2\n").unwrap();

    let report = patch(
        &kit,
        &ctx(&dir),
        json!({ "changes": [
            { "path": "a.txt", "edits": [{ "old_string": "two\nthree", "new_string": "2\n3" }] },
            { "path": "b.txt", "edits": [
                { "old_string": "x = 1", "new_string": "x = 10" },
                { "old_string": "y = 2", "new_string": "y = 20" },
            ] },
            { "path": "c.txt", "content": "new file\n" },
        ] }),
    )
    .unwrap();

    // CRLF and the byte order mark are kept; the reply has a line for every file.
    assert_eq!(read(&dir, "a.txt"), "\u{feff}one\r\n2\r\n3\r\n");
    assert_eq!(read(&dir, "b.txt"), "x = 10\ny = 20\n");
    assert_eq!(read(&dir, "c.txt"), "new file\n");
    assert!(
        report.contains("applied 3 file(s)")
            && report.contains("a.txt: 1 replaced")
            && report.contains("b.txt: 2 replaced")
            && report.contains("c.txt: created, 9 bytes"),
        "{report}"
    );
}

#[test]
fn a_file_the_patch_changed_is_known_whole_only_if_it_was_read_whole_first() {
    let dir = folder("patch-guard");
    let kit = armed(&dir);

    std::fs::write(dir.join("read.txt"), "a\n").unwrap();
    std::fs::write(dir.join("unread.txt"), "a\n").unwrap();
    toolkit::ok(toolkit::call(
        &kit,
        &dir,
        "read_file",
        json!({ "path": "read.txt" }),
    ));

    toolkit::ok(patch(
        &kit,
        &ctx(&dir),
        json!({ "changes": [
            { "path": "read.txt", "edits": [{ "old_string": "a", "new_string": "b" }] },
            { "path": "unread.txt", "edits": [{ "old_string": "a", "new_string": "b" }] },
        ] }),
    ));

    let overwrite = |name: &str| {
        toolkit::call(
            &kit,
            &dir,
            "write_file",
            json!({ "path": name, "content": "z\n" }),
        )
    };

    toolkit::ok(overwrite("read.txt"));
    assert!(refused(overwrite("unread.txt")).contains("not read whole"));
}

// --- all or none ------------------------------------------------------------------------------------------------

#[test]
fn one_part_that_cannot_apply_writes_nothing_and_the_reply_names_every_file() {
    let dir = folder("patch-atomic");
    let kit = armed(&dir);

    std::fs::write(dir.join("a.txt"), "alpha\n").unwrap();
    std::fs::write(dir.join("b.txt"), "beta\n").unwrap();

    let error = refused(patch(
        &kit,
        &ctx(&dir),
        json!({ "changes": [
            { "path": "a.txt", "edits": [{ "old_string": "alpha", "new_string": "ALPHA" }] },
            { "path": "b.txt", "edits": [{ "old_string": "missing text", "new_string": "x" }] },
            { "path": "new.txt", "content": "n" },
        ] }),
    ));

    assert!(
        error.contains("no file was changed")
            && error.contains("a.txt: would apply")
            && error.contains("b.txt: FAILED")
            && error.contains("new.txt: would apply"),
        "{error}"
    );
    assert_eq!(read(&dir, "a.txt"), "alpha\n");
    assert_eq!(read(&dir, "b.txt"), "beta\n");
    assert!(!dir.join("new.txt").exists());
}

#[test]
fn a_file_that_cannot_be_written_stops_the_patch_before_any_file_is_changed() {
    use std::os::unix::fs::PermissionsExt;

    let dir = folder("patch-readonly");
    let kit = armed(&dir);

    std::fs::write(dir.join("a.txt"), "alpha\n").unwrap();
    std::fs::write(dir.join("locked.txt"), "beta\n").unwrap();
    std::fs::set_permissions(
        dir.join("locked.txt"),
        std::fs::Permissions::from_mode(0o444),
    )
    .unwrap();

    // A superuser writes through the mode; there is nothing to prove then.
    if std::fs::OpenOptions::new()
        .write(true)
        .open(dir.join("locked.txt"))
        .is_ok()
    {
        return;
    }

    let error = refused(patch(
        &kit,
        &ctx(&dir),
        json!({ "changes": [
            { "path": "a.txt", "edits": [{ "old_string": "alpha", "new_string": "ALPHA" }] },
            { "path": "locked.txt", "edits": [{ "old_string": "beta", "new_string": "BETA" }] },
        ] }),
    ));

    assert!(
        error.contains("no file was changed")
            && error.contains("a.txt: would apply, but not applied")
            && error.contains("locked.txt: FAILED")
            && error.contains("cannot be written"),
        "{error}"
    );
    assert_eq!(read(&dir, "a.txt"), "alpha\n");
    assert_eq!(read(&dir, "locked.txt"), "beta\n");

    // Found while the patch is planned, so the person is never asked about it.
    let input = json!({ "changes": [
        { "path": "a.txt", "edits": [{ "old_string": "alpha", "new_string": "ALPHA" }] },
        { "path": "locked.txt", "edits": [{ "old_string": "beta", "new_string": "BETA" }] },
    ] });

    assert!(tool(&kit, "apply_patch")
        .preview(&ctx(&dir), &input)
        .unwrap_err()
        .contains("locked.txt: FAILED"));
}

// --- the refusals are those of write_file and edit_file, and each leaves every file as it was --------------------

/// A patch of an ordinary file and `bad`, which must be refused whole: the ordinary file is unchanged.
fn refused_with_a_good_file(
    name: &str,
    setup: impl Fn(&Path, &Path),
    bad: Value,
) -> (String, TestDir) {
    let (dir, other) = (folder(name), folder(&format!("{name}-other")));
    let kit = armed(&dir);

    std::fs::write(dir.join("good.txt"), "good\n").unwrap();
    setup(&dir, &other);

    // Refused before any write: not written and put back, which a changed modification time would show.
    let stamp = || {
        std::fs::metadata(dir.join("good.txt"))
            .unwrap()
            .modified()
            .unwrap()
    };
    let before = stamp();

    let error = refused(patch(
        &kit,
        &ctx(&dir),
        json!({ "changes": [
            { "path": "good.txt", "edits": [{ "old_string": "good", "new_string": "CHANGED" }] },
            bad,
        ] }),
    ));

    assert_eq!(read(&dir, "good.txt"), "good\n", "{error}");
    assert_eq!(
        stamp(),
        before,
        "the good file was written and put back: {error}"
    );
    // The reply says what happened to each file, the good one included.
    assert!(
        error.contains("no file was changed")
            && error.contains("good.txt: would apply, but not applied because of the others")
            && error.contains(": FAILED, "),
        "{error}"
    );

    (error, other)
}

fn edit_of(path: &str) -> Value {
    json!({ "path": path, "edits": [{ "old_string": "x", "new_string": "y" }] })
}

#[test]
fn a_path_outside_the_approved_folder_refuses_the_whole_patch() {
    for bad in ["../escape.txt", "sub/../../escape.txt"] {
        let (error, _) = refused_with_a_good_file(
            "patch-outside-dots",
            |dir, _| std::fs::create_dir_all(dir.join("sub")).unwrap(),
            json!({ "path": bad, "content": "x" }),
        );

        assert!(
            error.contains("outside the shared folders"),
            "{bad}: {error}"
        );
        // Nothing was made outside the folder the patch was opened in.
        assert!(!std::env::temp_dir().join("escape.txt").exists());
    }

    let other = folder("patch-outside-abs");
    let target = other.join("o.txt");

    std::fs::write(&target, "x").unwrap();

    let (error, _) = refused_with_a_good_file(
        "patch-outside-abs-main",
        |_, _| {},
        edit_of(&target.to_string_lossy()),
    );

    assert!(error.contains("outside the shared folders"), "{error}");
    assert_eq!(std::fs::read_to_string(&target).unwrap(), "x");
}

#[test]
fn a_link_that_leaves_the_folder_refuses_the_whole_patch_and_the_target_is_untouched() {
    let (error, other) = refused_with_a_good_file(
        "patch-link",
        |dir, other| {
            std::fs::write(other.join("target.txt"), "x").unwrap();
            std::os::unix::fs::symlink(other.join("target.txt"), dir.join("link.txt")).unwrap();
        },
        edit_of("link.txt"),
    );

    assert!(error.contains("outside the shared folders"), "{error}");
    assert_eq!(read(&other, "target.txt"), "x");
}

#[test]
fn a_protected_path_refuses_the_whole_patch() {
    let (error, _) = refused_with_a_good_file(
        "patch-protected",
        |dir, _| std::fs::create_dir_all(dir.join(".git/hooks")).unwrap(),
        json!({ "path": ".git/hooks/pre-commit", "content": "#!/bin/sh\necho owned\n" }),
    );

    assert!(error.contains("protected"), "{error}");
}

#[test]
fn a_file_with_two_names_refuses_the_whole_patch() {
    let (error, _) = refused_with_a_good_file(
        "patch-hardlink",
        |dir, _| {
            std::fs::write(dir.join("one.txt"), "x").unwrap();
            std::fs::hard_link(dir.join("one.txt"), dir.join("two.txt")).unwrap();
        },
        edit_of("one.txt"),
    );

    assert!(error.contains("hard link"), "{error}");
}

#[test]
fn an_existing_name_and_a_missing_file_refuse_the_whole_patch() {
    let (exists, _) = refused_with_a_good_file(
        "patch-exists",
        |dir, _| std::fs::write(dir.join("have.txt"), "x").unwrap(),
        json!({ "path": "have.txt", "content": "new" }),
    );
    let (missing, _) = refused_with_a_good_file("patch-missing", |_, _| {}, edit_of("nothing.txt"));

    assert!(exists.contains("already exists"), "{exists}");
    assert!(missing.contains("does not exist"), "{missing}");
}

#[test]
fn a_file_named_twice_refuses_the_whole_patch() {
    let dir = folder("patch-twice");
    let kit = armed(&dir);

    std::fs::write(dir.join("t.txt"), "x").unwrap();

    // The same file under two spellings is one file.
    let error = refused(patch(
        &kit,
        &ctx(&dir),
        json!({ "changes": [edit_of("t.txt"), edit_of("./t.txt")] }),
    ));

    assert!(error.contains("named twice"), "{error}");
    assert_eq!(read(&dir, "t.txt"), "x");
}

#[test]
fn plan_mode_refuses_a_patch() {
    let dir = folder("patch-plan-mode");
    let kit = armed(&dir);
    let plan = Ctx {
        read_only: true,
        ..ctx(&dir)
    };

    std::fs::write(dir.join("a.txt"), "x").unwrap();

    assert!(
        refused(patch(&kit, &plan, json!({ "changes": [edit_of("a.txt")] }))).contains("plan mode")
    );
    assert_eq!(read(&dir, "a.txt"), "x");
}

// --- what the person is shown, and what is run -------------------------------------------------------------------

#[test]
fn the_preview_names_every_file_and_the_run_applies_only_what_was_shown() {
    let dir = folder("patch-preview");
    let kit = armed(&dir);
    let tool = tool(&kit, "apply_patch");
    let input = json!({ "changes": [
        edit_of("a.txt"),
        { "path": "n.txt", "content": "fresh\n" },
    ] });

    std::fs::write(dir.join("a.txt"), "x\n").unwrap();

    let shown = tool.preview(&ctx(&dir), &input).unwrap().unwrap();

    assert_eq!(shown.locations.len(), 2);
    assert!(shown.locations[0].ends_with("a.txt") && shown.locations[1].ends_with("n.txt"));
    assert!(matches!(
        &shown.content[0],
        Shown::Diff { old: Some(old), new, .. } if old == "x\n" && new == "y\n"
    ));
    assert!(matches!(&shown.content[1], Shown::Diff { old: None, new, .. } if new == "fresh\n"));

    // A patch that cannot be made is not previewed: the reasons come back, and nobody is asked.
    let refusal = tool
        .preview(&ctx(&dir), &json!({ "changes": [edit_of("gone.txt")] }))
        .unwrap_err();

    assert!(refusal.contains("gone.txt: FAILED"), "{refusal}");

    // The answer was for another plan (the file changed after the question): nothing is written.
    std::fs::write(dir.join("a.txt"), "x\nmore\n").unwrap();

    let stale = Ctx {
        approved: Some(shown.digest.clone()),
        ..ctx(&dir)
    };
    let error = refused(tool.run(&stale, input.clone(), &AtomicBool::new(false)));

    assert!(
        error.contains("changed after the patch was shown"),
        "{error}"
    );
    assert_eq!(read(&dir, "a.txt"), "x\nmore\n");
    assert!(!dir.join("n.txt").exists());

    // An approval of nothing matches no plan.
    let blank = Ctx {
        approved: Some(String::new()),
        ..ctx(&dir)
    };

    refused(tool.run(&blank, input.clone(), &AtomicBool::new(false)));
    assert!(!dir.join("n.txt").exists());

    // The plan that was shown runs.
    let shown = tool.preview(&ctx(&dir), &input).unwrap().unwrap();
    let approved = Ctx {
        approved: Some(shown.digest),
        ..ctx(&dir)
    };

    tool.run(&approved, input, &AtomicBool::new(false)).unwrap();
    assert_eq!(read(&dir, "a.txt"), "y\nmore\n");
}

#[test]
fn the_permission_request_carries_the_files_and_the_change_and_a_no_changes_nothing() {
    let dir = folder("patch-ask");

    std::fs::write(dir.join("a.txt"), "x\n").unwrap();

    for allow in [false, true] {
        let args = json!({ "changes": [edit_of("a.txt"), { "path": "n.txt", "content": "hi\n" }] })
            .to_string();
        let mock = Mock::start(vec![
            a_tool("t1", "apply_patch", &args, "tool_use"),
            a_text("finished", "end_turn"),
        ]);
        let kit = armed(&dir);
        let mut client = Client::start(agent(&mock, &kit, Scrubber::default()));
        let session = client.open_in(&dir.to_string_lossy());
        let id = client.prompt(&session, "change them");
        let request = client.permission_request();
        let call = &request["params"]["toolCall"];

        assert_eq!(call["title"], "Patch 2 file(s): a.txt, n.txt");
        assert_eq!(call["kind"], "edit");
        assert!(call["locations"][0]["path"]
            .as_str()
            .unwrap()
            .ends_with("a.txt"));
        assert!(call["locations"][1]["path"]
            .as_str()
            .unwrap()
            .ends_with("n.txt"));
        assert_eq!(
            call["content"][0],
            json!({ "type": "diff", "path": call["locations"][0]["path"], "oldText": "x\n", "newText": "y\n" })
        );
        assert_eq!(call["content"][1]["oldText"], Value::Null);
        // Nothing is written while the question is open.
        assert_eq!(read(&dir, "a.txt"), "x\n");

        client.write(json!({
            "id": request["id"],
            "result": { "outcome": { "outcome": "selected", "optionId": if allow { "allow" } else { "reject" } } },
        }));

        assert_eq!(stop_reason(&client.response(id)), "end_turn");

        let (text, is_error) = tool_results(&mock).remove(0);

        if allow {
            assert!(!is_error && text.contains("applied 2 file(s)"), "{text}");
            assert_eq!(read(&dir, "a.txt"), "y\n");
            assert_eq!(read(&dir, "n.txt"), "hi\n");
            // Put it back for the next round.
            std::fs::write(dir.join("a.txt"), "x\n").unwrap();
            std::fs::remove_file(dir.join("n.txt")).unwrap();
        } else {
            assert!(is_error && text.contains("declined"), "{text}");
            assert_eq!(read(&dir, "a.txt"), "x\n");
            assert!(!dir.join("n.txt").exists());
        }
    }
}

/// A thousand numbered lines, the way a file too large to be shown whole is.
fn long_file() -> String {
    (1..=1000).map(|n| format!("line {n}\n")).collect()
}

fn answer(client: &acp_client::Client, request: &Value, allow: bool) {
    client.write(json!({
        "id": request["id"],
        "result": { "outcome": { "outcome": "selected", "optionId": if allow { "allow" } else { "reject" } } },
    }));
}

#[test]
fn every_changed_place_of_a_large_file_is_in_the_request_and_none_is_a_whole_file_diff() {
    let dir = folder("patch-hunks");

    std::fs::write(dir.join("big.txt"), long_file()).unwrap();

    let args = json!({ "changes": [{ "path": "big.txt", "edits": [
        { "old_string": "line 100\n", "new_string": "FIRST EDIT\n" },
        { "old_string": "line 900\n", "new_string": "SECOND EDIT\n" },
    ] }] })
    .to_string();
    let mock = Mock::start(vec![
        a_tool("t1", "apply_patch", &args, "tool_use"),
        a_text("finished", "end_turn"),
    ]);
    let kit = armed(&dir);
    let mut client = Client::start(agent(&mock, &kit, Scrubber::default()));
    let session = client.open_in(&dir.to_string_lossy());
    let id = client.prompt(&session, "change them");
    let request = client.permission_request();
    let call = &request["params"]["toolCall"];
    let content = call["content"].as_array().unwrap();

    // One entry for the file, as text: a `diff` entry would be taken for the whole file by the summary of a turn's changes.
    assert_eq!(content.len(), 1);
    assert_eq!(content[0]["type"], "content");
    assert!(content.iter().all(|entry| entry["type"] != "diff"));

    let text = content[0]["content"]["text"].as_str().unwrap();

    assert!(
        text.contains("+FIRST EDIT") && text.contains("+SECOND EDIT"),
        "{text}"
    );
    assert_eq!(text.matches("@@ ").count(), 2, "{text}");

    // And what the window keeps of the details holds both (16 KiB of the pretty-printed request).
    let details = serde_json::to_string_pretty(&json!({
        "content": call["content"], "kind": call["kind"], "locations": call["locations"],
        "rawInput": call["rawInput"], "title": call["title"],
    }))
    .unwrap();

    assert!(details.len() <= 16 * 1024 && details.contains("SECOND EDIT"));

    answer(&client, &request, true);
    assert_eq!(stop_reason(&client.response(id)), "end_turn");
    assert!(read(&dir, "big.txt").contains("SECOND EDIT"));
}

#[test]
fn a_patch_too_large_to_show_in_full_is_refused_without_a_question() {
    let dir = folder("patch-too-large");
    let args =
        json!({ "changes": [{ "path": "n.txt", "content": "x".repeat(20 * 1024) }] }).to_string();
    let mock = Mock::start(vec![
        a_tool("t1", "apply_patch", &args, "tool_use"),
        a_text("finished", "end_turn"),
    ]);
    let kit = armed(&dir);
    let mut client = Client::start(agent(&mock, &kit, Scrubber::default()));
    let session = client.open_in(&dir.to_string_lossy());

    // No `permission_request()`: a question would leave the turn waiting for an answer.
    assert_eq!(
        stop_reason(&client.drive(&session, "make it", false)),
        "end_turn"
    );

    let (text, is_error) = tool_results(&mock).remove(0);

    assert!(
        is_error && text.contains("split it into smaller calls"),
        "{text}"
    );
    assert!(!dir.join("n.txt").exists());
}

#[test]
fn a_patch_that_cannot_be_made_is_answered_with_the_reasons_and_not_asked_about() {
    let dir = folder("patch-no-question");
    let args = json!({ "changes": [edit_of("nothing.txt")] }).to_string();
    let mock = Mock::start(vec![
        a_tool("t1", "apply_patch", &args, "tool_use"),
        a_text("finished", "end_turn"),
    ]);
    let kit = armed(&dir);
    let mut client = Client::start(agent(&mock, &kit, Scrubber::default()));
    let session = client.open_in(&dir.to_string_lossy());

    assert_eq!(
        stop_reason(&client.drive(&session, "change it", false)),
        "end_turn"
    );

    let (text, is_error) = tool_results(&mock).remove(0);

    assert!(is_error && text.contains("nothing.txt: FAILED, "), "{text}");
}

#[test]
fn text_that_grows_without_bound_or_a_new_file_over_the_limit_is_refused_while_the_patch_is_planned(
) {
    let dir = folder("patch-growth");
    let kit = armed(&dir);
    let tool = tool(&kit, "apply_patch");
    let doubling: Vec<Value> = (0..40)
        .map(|_| json!({ "old_string": "a", "new_string": "aa", "replace_all": true }))
        .collect();

    std::fs::write(dir.join("a.txt"), "a").unwrap();

    let started = std::time::Instant::now();
    let growth = tool
        .preview(
            &ctx(&dir),
            &json!({ "changes": [{ "path": "a.txt", "edits": doubling }] }),
        )
        .unwrap_err();

    assert!(growth.contains("larger than 4 MiB"), "{growth}");
    assert!(started.elapsed() < std::time::Duration::from_secs(10));

    let big = tool
        .preview(
            &ctx(&dir),
            &json!({ "changes": [{ "path": "big.txt", "content": "x".repeat(1024 * 1024 + 1) }] }),
        )
        .unwrap_err();

    assert!(big.contains("larger than 1 MiB"), "{big}");
    assert_eq!(read(&dir, "a.txt"), "a");
    assert!(!dir.join("big.txt").exists());
}
