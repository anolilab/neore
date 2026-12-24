//! What the first-party agent's write guard knows of a file, and where it keeps what a result was too long to carry: a
//! file is known whole only by reads that show it as it is, an edit does not make one known, and another agent's
//! sandboxed command cannot read the saved output.
//!
//! `cargo test --no-default-features --features agent --test agent_guard`
#![cfg(all(feature = "agent", unix))]

#[path = "common/http_mock.rs"]
mod http_mock;
#[path = "common/model_mock.rs"]
mod model_mock;
#[path = "common/toolkit.rs"]
mod toolkit;

use std::path::{Path, PathBuf};

use device_core::agent::{Scrubber, Toolkit};
use serde_json::json;
use toolkit::{call, folder, kit, ok, policy, refused};

// --- what the model saw is what the write guard knows ---------------------------------------------------------------

const SECRET: &str = "sk-ant-hidden-5d2e8f11";

#[test]
fn a_file_with_a_secret_in_it_is_never_known_whole_so_it_cannot_be_overwritten_with_the_hidden_text(
) {
    let dir = folder("tools-guard-secret");
    let kit = Toolkit::new(policy(&dir).resolve(), Scrubber::new([SECRET.to_owned()]));
    let text = format!("key = \"{SECRET}\"\nname = old\n");

    std::fs::write(dir.join("cfg.toml"), &text).unwrap();

    // What the agent returns is scrubbed where the loop sees it; the tool itself says the file cannot be known whole.
    let shown = ok(call(&kit, &dir, "read_file", json!({ "path": "cfg.toml" })));

    assert!(
        shown.contains("change it with edit_file, not write_file"),
        "{shown}"
    );

    // A write built from the scrubbed view would put the placeholder into the file: refused, and the file is intact.
    let error = refused(call(
        &kit,
        &dir,
        "write_file",
        json!({ "path": "cfg.toml", "content": "key = \"[secret removed]\"\nname = new\n" }),
    ));

    assert!(error.contains("edit_file"), "{error}");
    assert_eq!(std::fs::read_to_string(dir.join("cfg.toml")).unwrap(), text);

    // edit_file works on the real text and leaves the key where it is.
    ok(call(
        &kit,
        &dir,
        "edit_file",
        json!({ "path": "cfg.toml", "old_string": "name = old", "new_string": "name = new" }),
    ));
    assert_eq!(
        std::fs::read_to_string(dir.join("cfg.toml")).unwrap(),
        format!("key = \"{SECRET}\"\nname = new\n")
    );
}

#[test]
fn an_edit_does_not_make_a_file_that_was_never_read_into_one_that_was() {
    let dir = folder("tools-guard-edit");
    let kit = kit(&dir);
    let write = |content: &str| {
        call(
            &kit,
            &dir,
            "write_file",
            json!({ "path": "f.txt", "content": content }),
        )
    };
    let edit = |old: &str, new: &str| {
        call(
            &kit,
            &dir,
            "edit_file",
            json!({ "path": "f.txt", "old_string": old, "new_string": new }),
        )
    };

    std::fs::write(dir.join("f.txt"), "a\nb\nc\n").unwrap();

    // Edit one line without reading the file, then replace the whole of it: refused, and the edit is what is there.
    ok(edit("b", "B"));
    refused(write("everything else\n"));
    assert_eq!(
        std::fs::read_to_string(dir.join("f.txt")).unwrap(),
        "a\nB\nc\n"
    );

    // Read whole, edit, replace: the edit kept the record, now of the new text.
    ok(call(&kit, &dir, "read_file", json!({ "path": "f.txt" })));
    ok(edit("c", "C"));
    ok(write("rewritten\n"));
    assert_eq!(
        std::fs::read_to_string(dir.join("f.txt")).unwrap(),
        "rewritten\n"
    );
}

#[test]
fn reads_that_together_cover_a_long_file_make_it_known_whole_and_a_file_that_cannot_be_covered_says_so(
) {
    let dir = folder("tools-guard-ranges");
    let kit = kit(&dir);
    let read = |path: &str, offset: usize, limit: usize| {
        ok(call(
            &kit,
            &dir,
            "read_file",
            json!({ "path": path, "offset": offset, "limit": limit }),
        ))
    };
    let write = |path: &str| {
        call(
            &kit,
            &dir,
            "write_file",
            json!({ "path": path, "content": "replaced\n" }),
        )
    };
    let long: String = (1..=2500).map(|n| format!("line {n}\n")).collect();

    std::fs::write(dir.join("long.txt"), &long).unwrap();

    // The first 2,000 lines are the most one read gives: not the whole file.
    ok(call(&kit, &dir, "read_file", json!({ "path": "long.txt" })));
    refused(write("long.txt"));

    // The rest, in a second call, makes it whole; a change between the two reads starts the record over.
    read("long.txt", 2001, 1000);
    ok(write("long.txt"));

    std::fs::write(dir.join("long.txt"), &long).unwrap();
    read("long.txt", 1, 1000);
    std::fs::write(
        dir.join("long.txt"),
        long.replace("line 5\n", "line five\n"),
    )
    .unwrap();
    read("long.txt", 1001, 2000);
    refused(write("long.txt"));

    // A file with a line over the cap is never whole: write_file says to use edit_file, and edit_file works.
    let wide = format!("{}\nsecond\n", "x".repeat(3000));

    std::fs::write(dir.join("wide.txt"), &wide).unwrap();

    let shown = read("wide.txt", 1, 10);

    assert!(
        shown.contains("change it with edit_file, not write_file"),
        "{shown}"
    );
    assert!(refused(write("wide.txt")).contains("edit_file"));
    ok(call(
        &kit,
        &dir,
        "edit_file",
        json!({ "path": "wide.txt", "old_string": "second", "new_string": "2nd" }),
    ));
    assert!(std::fs::read_to_string(dir.join("wide.txt"))
        .unwrap()
        .ends_with("\n2nd\n"));
}

// --- the folder for what a result was too long to carry -------------------------------------------------------------

#[test]
fn another_agents_sandboxed_command_cannot_read_the_output_one_agent_saved() {
    let dir = folder("tools-spill-a");
    let other_dir = folder("tools-spill-b");
    let (mine, theirs) = (kit(&dir), kit(&other_dir));
    let printed = ok(call(
        &mine,
        &dir,
        "bash",
        json!({ "command": "seq 1 30000" }),
    ));
    let saved = printed
        .split("is in ")
        .nth(1)
        .and_then(|rest| rest.split(';').next())
        .unwrap()
        .to_owned();

    // The control: the agent that saved it reads it, and the file is where the sandbox hides things (under the home).
    assert!(ok(call(
        &mine,
        &dir,
        "read_file",
        json!({ "path": saved, "limit": 1 })
    ))
    .contains("1"));
    assert!(
        Path::new(&saved).starts_with(PathBuf::from(std::env::var_os("HOME").unwrap())),
        "{saved}"
    );

    // The command ran and was refused (Landlock and the macOS profile each say so in their own words).
    let read = ok(call(
        &theirs,
        &other_dir,
        "bash",
        json!({ "command": format!("cat '{saved}' 2>&1 | head -c 200; echo; echo checked") }),
    ));

    assert!(read.contains("checked"), "the command ran: {read}");
    assert!(
        read.contains("Permission denied") || read.contains("Operation not permitted"),
        "another agent's command was not refused: {read}"
    );
    assert!(
        !read.contains("\n2\n3\n") && !read.starts_with("1\n2\n"),
        "another agent's command read the saved output: {read}"
    );
}
