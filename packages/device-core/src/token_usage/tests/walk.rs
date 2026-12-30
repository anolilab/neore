//! Which files are read, and which are counted as unread.

use std::ffi::OsString;
use std::path::Path;

use serde_json::json;

use super::*;
use crate::config_dir::Platform;

#[test]
fn rule_13_a_line_over_the_limit_is_counted_when_it_holds_usage() {
    let mut logs = Logs::new("rule13-long");
    let long = "x".repeat(9_000);

    logs.limits.line_bytes = 2_000;
    logs.file(
        "claude/p/s1.jsonl",
        &[
            json!({ "type": "user", "text": long }),
            json!({ "type": "assistant", "text": long, "usage": {} }),
            json!({ "type": "assistant", "usage": {}, "z": long }),
            claude("msg_1", Some("req_1"), 5),
        ],
    );

    let usage = logs.read();

    assert_eq!((usage.unread_lines, usage.rows[0].answers), (2, 1));
}

#[test]
fn a_file_is_skipped_only_when_it_last_changed_before_the_first_day() {
    let mut logs = Logs::new("old");
    let path = logs.file("claude/p/s1.jsonl", &[claude("msg_1", Some("req_1"), 1)]);
    let old = std::time::UNIX_EPOCH + Duration::from_secs(1_600_000_000);

    // Given an old date, as a restored file has. The system's own record of the change is not older for it.
    std::fs::File::options()
        .write(true)
        .open(path)
        .unwrap()
        .set_modified(old)
        .unwrap();
    assert_eq!(logs.row().answers, 1);

    // The files here changed now, so all of them are older than days in the year 2100.
    let later = 4_102_444_800 * SECOND;

    logs.days = vec![day("2100-01-01", later, later + DAY)];
    logs.text(
        "claude/p/broken.jsonl",
        "{\"type\":\"assistant\",\"usage\"\n",
    );
    logs.text("sessions/rollout-old.jsonl.zst", "packed");
    assert_eq!(logs.read(), Usage::default());
}

#[test]
fn a_packed_session_is_unread_unless_the_plain_one_is_there() {
    let logs = Logs::new("packed");

    logs.text("sessions/rollout-x1.jsonl.zst", "packed");
    logs.text("sessions/rollout-x2.jsonl.zst", "packed");
    logs.file("sessions/rollout-x2.jsonl", &[meta("x2")]);
    logs.text("sessions/notes.txt", "\"usage\"");

    let usage = logs.read();

    assert_eq!((usage.unread_files, usage.compressed_files), (1, 1));
}

#[test]
fn a_file_or_a_number_of_files_over_the_limit_is_unread() {
    let mut logs = Logs::new("limits");

    for name in ["a", "b", "c"] {
        logs.file(
            &format!("claude/p/{name}.jsonl"),
            &[claude(name, Some(name), 1)],
        );
    }

    logs.limits.files = 2;
    assert_eq!(
        (logs.read().unread_files, logs.read().rows[0].answers),
        (1, 2)
    );

    logs.limits = Limits {
        file_bytes: 20,
        ..Limits::default()
    };
    assert_eq!((logs.read().unread_files, logs.read().rows), (3, vec![]));
}

#[cfg(unix)]
#[test]
fn no_link_is_followed_and_no_pipe_blocks() {
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::symlink;

    let logs = Logs::new("links");
    let elsewhere = logs.file("private/s9.jsonl", &[claude("msg_9", Some("req_9"), 9)]);

    logs.file("claude/p/s1.jsonl", &[claude("msg_1", Some("req_1"), 1)]);
    symlink(&elsewhere, logs.at("claude/p/link.jsonl")).unwrap();
    symlink(logs.at("private"), logs.at("claude/linked")).unwrap();

    let pipe = logs.at("claude/p/pipe.jsonl");
    let name = std::ffi::CString::new(pipe.as_os_str().as_bytes()).unwrap();

    // SAFETY: `name` is a NUL-terminated path that outlives the call.
    assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);

    let usage = logs.read();

    assert_eq!((usage.rows[0].tokens.output, usage.unread_files), (1, 2));

    // Put in the place of a file between the listing and the open.
    let stop = Stop {
        cancel: &AtomicBool::new(false),
        until: None,
    };
    let found = reading::find(&logs.folders(), 10, &stop).unwrap().files;
    let real = logs.at("claude/p/s1.jsonl");
    let open = || {
        reading::open(
            &found[0],
            i64::MIN,
            &Limits::default(),
            &reading::changed_at,
        )
    };

    std::fs::remove_file(&real).unwrap();
    symlink(&elsewhere, &real).unwrap();
    assert!(matches!(open(), Opened::Unread));
    std::fs::remove_file(&real).unwrap();
    std::fs::rename(&pipe, &real).unwrap();
    assert!(matches!(open(), Opened::Unread));
}

#[test]
fn a_long_path_is_read() {
    let logs = Logs::new("long-path");
    let deep = ["d".repeat(120), "e".repeat(120)].join("/");
    // Longer than the 260 characters Windows takes without the prefix `canonicalize` gives; made with it, too.
    let folder = logs.at(&format!("claude/{deep}"));

    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(
        folder.join("s1.jsonl"),
        format!("{}\n", claude("msg_1", Some("req_1"), 1)),
    )
    .unwrap();

    assert_eq!(logs.row().answers, 1);
}

#[test]
fn the_folders_come_from_the_agents_own_variables_or_the_home_folder() {
    let base = std::env::temp_dir();
    let at = |name: &str| base.join(name);
    let folders = |platform, set: &[(&str, OsString)]| {
        let set = set.to_vec();

        Folders::of(platform, move |name| {
            set.iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| value.clone())
        })
    };
    let home = Folders {
        claude: vec![
            at("me").join(".claude").join("projects"),
            at("me").join(".config").join("claude").join("projects"),
        ],
        codex: vec![
            at("me").join(".codex").join("sessions"),
            at("me").join(".codex").join("archived_sessions"),
        ],
        pi: vec![at("me").join(".pi").join("agent").join("sessions")],
        opencode: vec![at("me").join(".local").join("share").join("opencode")],
        opencode_databases: Vec::new(),
    };

    assert_eq!(folders(Platform::Mac, &[("HOME", at("me").into())]), home);
    assert_eq!(
        folders(
            Platform::Windows,
            &[
                ("USERPROFILE", at("me").into()),
                ("CLAUDE_CONFIG_DIR", "".into())
            ]
        ),
        home
    );

    let several = format!("{}, relative ,{}", at("one").display(), at("two").display());

    assert_eq!(
        folders(
            Platform::Other,
            &[
                ("HOME", at("me").into()),
                ("CLAUDE_CONFIG_DIR", several.into()),
                ("CODEX_HOME", at("three").into()),
                ("PI_CODING_AGENT_DIR", "~/own".into()),
                ("PI_CODING_AGENT_SESSION_DIR", at("four").into()),
                ("XDG_DATA_HOME", at("five").into()),
                ("OPENCODE_DB", "own.db".into()),
            ]
        ),
        Folders {
            claude: vec![at("one").join("projects"), at("two").join("projects")],
            codex: vec![
                at("three").join("sessions"),
                at("three").join("archived_sessions")
            ],
            pi: vec![at("me").join("own").join("sessions"), at("four")],
            opencode: vec![at("five").join("opencode")],
            opencode_databases: vec![at("five").join("opencode").join("own.db")],
        }
    );

    // A folder of sessions that is the home folder, or around it, would be a search of everything there.
    for wide in ["~".into(), base.clone().into_os_string()] {
        let found = folders(
            Platform::Other,
            &[
                ("HOME", at("me").into()),
                ("PI_CODING_AGENT_SESSION_DIR", wide),
            ],
        );

        assert_eq!(found.pi, home.pi);
    }

    let set = |database: OsString| {
        let set = [("HOME", at("me").into()), ("OPENCODE_DB", database)];

        folders(Platform::Other, &set)
    };

    assert_eq!(set(at("six.db").into()).opencode_databases, [at("six.db")]);
    assert_eq!(set(":memory:".into()), home);

    let all = set(at("six.db").into());

    assert_eq!(
        all.clone().only(&[Agent::Pi]),
        Folders {
            pi: home.pi.clone(),
            ..Folders::default()
        }
    );
    assert_eq!(
        all.clone().only(&[Agent::OpenCode]),
        Folders {
            opencode: all.opencode,
            opencode_databases: all.opencode_databases,
            ..Folders::default()
        }
    );
    assert_eq!(folders(Platform::Other, &[]), Folders::default());
}

#[test]
fn a_folder_of_sessions_that_only_looks_like_another_one_than_the_home_folder_is_not_read() {
    let base = TestDir::new("usage-home").canonical();
    let home = base.join("me");
    let sessions_of = |folder: &Path| {
        let set = [
            ("HOME", home.clone()),
            ("PI_CODING_AGENT_SESSION_DIR", folder.to_owned()),
        ];

        Folders::of(Platform::Other, move |name| {
            set.iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| value.clone().into_os_string())
        })
        .pi
    };

    std::fs::create_dir_all(home.join("sessions")).unwrap();

    assert_eq!(sessions_of(&home.join("sessions").join("..")).len(), 1);
    assert_eq!(sessions_of(&home.join("sessions")).len(), 2);

    #[cfg(unix)]
    {
        let link = base.join("link");

        std::os::unix::fs::symlink(&home, &link).unwrap();

        assert_eq!(sessions_of(&link).len(), 1);
    }
}

#[test]
fn a_folder_that_is_not_there_is_empty_and_one_named_twice_is_read_once() {
    let logs = Logs::new("folders");

    assert_eq!(logs.read(), Usage::default());
    logs.text("sessions/rollout-x1.jsonl.zst", "packed");

    let twice = Folders {
        codex: vec![logs.at("sessions"), logs.at("sessions")],
        ..Folders::default()
    };
    let stop = Stop {
        cancel: &AtomicBool::new(false),
        until: None,
    };

    assert_eq!(reading::find(&twice, 10, &stop).unwrap().files.len(), 1);
}

#[cfg(unix)]
#[test]
fn a_link_that_may_hide_logs_is_unread_and_one_into_the_same_folder_is_not() {
    use std::os::unix::fs::symlink;

    let logs = Logs::new("hidden");
    let unread = |link: &str, to: PathBuf| {
        let link = logs.at(&format!("claude/p/{link}"));

        symlink(to, &link).unwrap();

        let unread = logs.read().unread_files;

        std::fs::remove_file(link).unwrap();
        unread
    };

    logs.file("claude/p/s1.jsonl", &[claude("msg_1", Some("req_1"), 1)]);
    logs.file("private/s9.jsonl", &[claude("msg_9", Some("req_9"), 9)]);
    logs.text("private/notes.txt", "");

    assert_eq!(unread("folder", logs.at("private")), 1);
    assert_eq!(unread("file.jsonl", logs.at("private/s9.jsonl")), 1);
    assert_eq!(unread("packed.jsonl.zst", logs.at("private/s9.jsonl")), 1);
    assert_eq!(unread("gone.jsonl", logs.at("private/gone")), 1);

    assert_eq!(unread("gone", logs.at("private/gone")), 0);
    assert_eq!(unread("notes.txt", logs.at("private/notes.txt")), 0);
    assert_eq!(unread("same", logs.at("claude/p")), 0);
    assert_eq!(unread("same.jsonl", logs.at("claude/p/s1.jsonl")), 0);
}

#[cfg(unix)]
#[test]
fn a_name_that_cannot_be_looked_at_is_unread() {
    use std::os::unix::fs::PermissionsExt;

    // SAFETY: geteuid has no preconditions. Root looks at every name, so there is nothing to count.
    if unsafe { libc::geteuid() } == 0 {
        return;
    }

    let logs = Logs::new("unknown");

    logs.file("claude/p/s1.jsonl", &[claude("msg_1", Some("req_1"), 1)]);
    // Its names can be listed and nothing more.
    std::fs::set_permissions(logs.at("claude/p"), std::fs::Permissions::from_mode(0o400)).unwrap();
    assert_eq!(logs.read().unread_files, 1);
}

#[test]
fn a_packed_session_is_unread_when_only_a_folder_has_its_plain_name() {
    let logs = Logs::new("packed-folder");

    logs.text("sessions/rollout-x1.jsonl.zst", "packed");
    std::fs::create_dir_all(logs.at("sessions/rollout-x1.jsonl")).unwrap();

    let usage = logs.read();

    assert_eq!((usage.unread_files, usage.compressed_files), (1, 1));
}

#[test]
fn a_file_that_grows_past_the_limit_while_it_is_read_is_unread_from_there() {
    let logs = Logs::new("grows");
    let line = format!("{}\n", claude("msg_1", Some("req_1"), 1));
    let path = logs.text("claude/p/s1.jsonl", &line);
    let stop = Stop {
        cancel: &AtomicBool::new(false),
        until: None,
    };
    let found = reading::find(&logs.folders(), 10, &stop).unwrap().files;
    // Exactly as long as the file when it is opened.
    let limits = Limits {
        file_bytes: line.len() as u64,
        ..Limits::default()
    };
    let read = |more: &str| {
        let Opened::Lines(mut lines) =
            reading::open(&found[0], i64::MIN, &limits, &reading::changed_at)
        else {
            panic!("the file is not over the limit yet");
        };
        let mut taken = 0;

        std::fs::write(&path, format!("{line}{more}")).unwrap();

        let wanted = [memchr::memmem::Finder::new("usage")];
        let unread = lines.each(&wanted, &stop, |_| {
            taken += 1;

            Ok(())
        });

        (taken, unread.unwrap().rest)
    };

    assert_eq!(read(""), (1, false));
    assert_eq!(read(&line), (1, true));
}

#[test]
fn a_file_is_old_a_day_before_the_days_and_a_week_before_them_where_a_change_is_noted_late() {
    for (left, is_noted_late) in [(DAY, false), (7 * DAY, true)] {
        assert!(!reading::is_before(MONDAY - left, MONDAY, is_noted_late));
        assert!(reading::is_before(MONDAY - left - 1, MONDAY, is_noted_late));
    }
}
