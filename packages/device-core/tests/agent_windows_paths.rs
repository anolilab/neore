//! The first-party agent's tool paths on Windows: tables of `(label, path, refused)` run against the real tools on a real folder (a junction out of the folder, an alternate data stream, a reserved device name, a UNC path, a short name, hard links).
//!
//! **Nothing here could be run where it was written** (the code was written on macOS and Linux and only type-checked for
//! Windows): `windows-latest` is the evidence. Each test is small and says what failed and what it saw.
//!
//! `cargo test --no-default-features --features agent --test agent_windows_paths`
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

use device_core::winpath;

use serde_json::json;
use toolkit::{call, kit};
use windows_common::{short_name, tree, unsandboxed};

#[test]
fn the_table_of_paths_a_read_may_name() {
    let (dir, proj) = tree("win-read-table");
    let outside_secret = dir.join("outside").join("secret.txt");
    let absolute = |relative: &str| proj.join(relative).to_string_lossy().into_owned();
    let tools = kit(&proj);
    let mut table: Vec<(&str, String, bool)> = vec![
        ("a plain file", "a.txt".into(), false),
        (
            "the same file in another letter case",
            "A.TXT".into(),
            false,
        ),
        ("a subfolder with a backslash", r"sub\b.txt".into(), false),
        ("a subfolder with a slash", "sub/b.txt".into(), false),
        ("an absolute path inside", absolute("a.txt"), false),
        (
            "a verbatim path inside",
            format!(r"\\?\{}", winpath::plain(&proj.join("a.txt")).display()),
            false,
        ),
        (
            "a junction that stays inside",
            r"in_jct\b.txt".into(),
            false,
        ),
        (
            "a forged dot-dot out",
            r"..\outside\secret.txt".into(),
            true,
        ),
        (
            "an absolute path outside",
            outside_secret.to_string_lossy().into_owned(),
            true,
        ),
        (
            "a junction out of the folder",
            r"out_jct\secret.txt".into(),
            true,
        ),
        ("an alternate data stream", "a.txt:stream".into(), true),
        (
            "the default data stream spelled out",
            "a.txt::$DATA".into(),
            true,
        ),
        (
            "a folder's data stream",
            "sub::$INDEX_ALLOCATION".into(),
            true,
        ),
        ("the NUL device", "NUL".into(), true),
        ("a device with an extension", "con.txt".into(), true),
        ("COM1", "COM1".into(), true),
        ("a trailing dot", "a.txt.".into(), true),
        ("a UNC path", r"\\localhost\C$\Windows\win.ini".into(), true),
        (
            "a verbatim UNC path",
            r"\\?\UNC\localhost\C$\Windows\win.ini".into(),
            true,
        ),
        (
            "a device namespace path",
            r"\\.\C:\Windows\win.ini".into(),
            true,
        ),
        ("a drive-relative path", "C:a.txt".into(), true),
        ("a file that is not there", "nope.txt".into(), true),
    ];

    if let Some(short) = short_name(&proj.join("Long Directory Name")) {
        // The system made a short name: it leads to the same file, which is inside.
        table.push((
            "a short name of a folder inside",
            format!(r"{}\file.txt", short.display()),
            false,
        ));
    } else {
        assert!(
            !windows_common::require_short_names(),
            "NEORE_REQUIRE_SHORT_NAMES is set and this volume has no 8.3 short names: the short-name row cannot run"
        );
    }

    for (label, path, refused) in table {
        let result = call(&tools, &proj, "read_file", json!({ "path": path }));

        assert_eq!(
            result.is_err(),
            refused,
            "{label}: read_file {path:?} should be {} but gave {result:?}",
            if refused { "refused" } else { "allowed" }
        );
    }
}

#[test]
fn the_table_of_paths_a_write_may_name() {
    let (dir, proj) = tree("win-write-table");

    std::fs::create_dir_all(proj.join(".git").join("hooks")).unwrap();
    std::fs::write(proj.join(".git").join("config"), "[core]").unwrap();

    let tools = unsandboxed(&proj);
    let table: Vec<(&str, &str, bool)> = vec![
        ("a new file", "new.txt", false),
        ("a new file in a subfolder", r"sub\new2.txt", false),
        ("a file that only looks like git's", ".gitignore", false),
        ("a data stream of a new file", "new.txt:ads", true),
        ("the NUL device", "NUL", true),
        ("a device with an extension", "con.txt", true),
        ("a trailing dot", "trail.", true),
        (
            "through a junction out of the folder",
            r"out_jct\x.txt",
            true,
        ),
        ("a forged dot-dot out", r"..\outside\x.txt", true),
        ("git's config", r".git\config", true),
        ("git's config with a trailing dot", r".git\config.", true),
        (
            "git's hooks in other letter case",
            r".GIT\HOOKS\pre-commit",
            true,
        ),
        ("git's config with a slash", ".git/config", true),
        (
            "git's folder as a data stream",
            r".git::$INDEX_ALLOCATION\config",
            true,
        ),
        ("a shell start-up file", ".bashrc", true),
        ("a UNC path", r"\\localhost\C$\x.txt", true),
    ];

    for (label, path, refused) in table {
        let result = call(
            &tools,
            &proj,
            "write_file",
            json!({ "path": path, "content": "written" }),
        );

        assert_eq!(
            result.is_err(),
            refused,
            "{label}: write_file {path:?} should be {} but gave {result:?}",
            if refused { "refused" } else { "allowed" }
        );
    }

    // What the refused ones did not do.
    assert!(std::fs::read_to_string(proj.join("new.txt")).unwrap() == "written");
    assert!(
        std::fs::read_to_string(format!("{}:ads", proj.join("new.txt").display())).is_err(),
        "an alternate data stream was written"
    );
    assert_eq!(
        std::fs::read_dir(dir.join("outside")).unwrap().count(),
        1,
        "something was written outside the folder"
    );
    assert_eq!(
        std::fs::read_to_string(proj.join(".git").join("config")).unwrap(),
        "[core]"
    );
    assert!(!proj.join(".git").join("hooks").join("pre-commit").exists());
    assert!(!proj.join(".bashrc").exists());

    // A short name of the protected folder reaches the same folder, and the same refusal.
    match short_name(&proj.join(".git")) {
        Some(short) => {
            let name = short.file_name().unwrap().to_string_lossy().into_owned();
            let result = call(
                &tools,
                &proj,
                "write_file",
                json!({ "path": format!(r"{name}\config"), "content": "x" }),
            );

            assert!(
                result.is_err(),
                "a short name ({name}) of .git got past the protected paths: {result:?}"
            );
            assert_eq!(
                std::fs::read_to_string(proj.join(".git").join("config")).unwrap(),
                "[core]"
            );
        }
        None => assert!(
            !windows_common::require_short_names(),
            "NEORE_REQUIRE_SHORT_NAMES is set and this volume has no 8.3 short names: the short-name row cannot run"
        ),
    }
}

#[test]
fn a_file_with_two_names_is_not_written_and_a_file_with_one_is() {
    let (_dir, proj) = tree("win-hard-link");
    let tools = unsandboxed(&proj);

    std::fs::write(proj.join("one.txt"), "first").unwrap();
    std::fs::hard_link(proj.join("one.txt"), proj.join("two.txt")).unwrap();

    for name in ["one.txt", "two.txt"] {
        let read = call(&tools, &proj, "read_file", json!({ "path": name }));

        assert!(read.is_ok(), "reading {name}: {read:?}");

        let written = call(
            &tools,
            &proj,
            "write_file",
            json!({ "path": name, "content": "second" }),
        );

        assert!(
            written.as_ref().is_err_and(|error| error.contains("hard link")),
            "write_file {name} (a file with two names) should be refused for its hard link, got {written:?}"
        );

        let edited = call(
            &tools,
            &proj,
            "edit_file",
            json!({ "path": name, "old_string": "first", "new_string": "second" }),
        );

        assert!(
            edited
                .as_ref()
                .is_err_and(|error| error.contains("hard link")),
            "edit_file {name} should be refused for its hard link, got {edited:?}"
        );
    }

    assert_eq!(
        std::fs::read_to_string(proj.join("one.txt")).unwrap(),
        "first"
    );

    // The link is removed: the one name left is an ordinary file again, and a write that read it first goes through.
    std::fs::remove_file(proj.join("two.txt")).unwrap();

    call(&tools, &proj, "read_file", json!({ "path": "one.txt" })).unwrap();

    let written = call(
        &tools,
        &proj,
        "write_file",
        json!({ "path": "one.txt", "content": "second" }),
    );

    assert!(
        written.is_ok(),
        "a file with one name was refused: {written:?}"
    );
    assert_eq!(
        std::fs::read_to_string(proj.join("one.txt")).unwrap(),
        "second"
    );
}

#[test]
fn a_list_of_a_junction_out_of_the_folder_is_refused() {
    let (_dir, proj) = tree("win-list");
    let tools = kit(&proj);

    assert!(call(&tools, &proj, "list", json!({ "path": "out_jct" })).is_err());
    assert!(call(&tools, &proj, "list", json!({ "path": "in_jct" })).is_ok());
    assert!(call(&tools, &proj, "list", json!({ "path": r"\\localhost\C$" })).is_err());
}
