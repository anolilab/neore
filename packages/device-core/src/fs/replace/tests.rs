use super::*;
use crate::test_dir::TestDir;
use std::fs;

fn setup(name: &str) -> (TestDir, Vec<PathBuf>) {
    let dir = TestDir::new(&format!("replace-{name}")).canonical();

    fs::write(dir.join("a.txt"), "the old text").unwrap();

    let roots = vec![dir.to_path_buf()];

    (dir, roots)
}

fn over(roots: &[PathBuf], text: &str, expected: &Expected) -> io::Result<()> {
    replace(
        roots,
        &roots[0].join("a.txt"),
        text.as_bytes(),
        &WriteRules::default(),
        expected,
    )
}

fn text_of(dir: &TestDir) -> String {
    fs::read_to_string(dir.join("a.txt")).unwrap()
}

/// Everything in the folder, so that a staged file left behind is seen.
fn names(dir: &TestDir) -> Vec<String> {
    let mut names: Vec<_> = fs::read_dir(dir.join("."))
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect();

    names.sort();
    names
}

/// Runs `act` on a disk that takes only `bytes` more.
fn on_a_full_disk<T>(bytes: usize, act: impl FnOnce() -> T) -> T {
    FAIL_AT.with(|at| at.set(Some(bytes)));

    let result = act();

    FAIL_AT.with(|at| at.set(None));
    result
}

/// Runs `act` with `save` made by someone else right before the exchange with the number it is given (0: the one that puts the new
/// text in place).
fn with_saves<T>(save: impl Fn(usize) + 'static, act: impl FnOnce() -> T) -> T {
    BEFORE_EXCHANGE.with(|hook| *hook.borrow_mut() = Some(Box::new(save)));

    let result = act();

    BEFORE_EXCHANGE.with(|hook| *hook.borrow_mut() = None);
    result
}

/// Runs `act` on a file system whose exchange answers `code`.
fn with_exchange_error<T>(code: i32, act: impl FnOnce() -> T) -> T {
    FAIL_EXCHANGE.with(|error| error.set(Some(code)));

    let result = act();

    FAIL_EXCHANGE.with(|error| error.set(None));
    result
}

/// Saves as editors do: another file, put under the name.
fn save_by_rename(dir: &Path, text: &str) {
    fs::write(dir.join("beside"), text).unwrap();
    fs::rename(dir.join("beside"), dir.join("a.txt")).unwrap();
}

#[test]
fn a_text_is_replaced_whole_by_a_shorter_a_longer_and_an_empty_one() {
    let (dir, roots) = setup("whole");

    for text in ["short", &"long ".repeat(1000), ""] {
        over(&roots, text, &Expected::Any).unwrap();
        assert_eq!(text_of(&dir), text);
    }

    assert_eq!(names(&dir), ["a.txt"]);
}

#[test]
fn a_full_disk_leaves_the_old_text_and_no_other_file() {
    let (dir, roots) = setup("full-disk");

    for bytes in [0, 5, 14] {
        on_a_full_disk(bytes, || {
            over(
                &roots,
                "a new text, and longer than the old",
                &Expected::Any,
            )
        })
        .unwrap_err();

        assert_eq!(text_of(&dir), "the old text");
        assert_eq!(names(&dir), ["a.txt"]);
    }
}

#[test]
fn a_file_that_changed_since_it_was_read_is_left_alone() {
    let (dir, roots) = setup("changed");
    let read = expectation(&roots, &roots[0].join("a.txt"));

    assert_eq!(read, Expected::Holds(Fingerprint::of(b"the old text")));
    // The same length, so the size alone would not tell.
    fs::write(dir.join("a.txt"), "THE OLD TEXT").unwrap();

    let error = over(&roots, "new", &read).unwrap_err();

    assert!(is_changed(&error));
    assert_eq!(error.to_string(), CHANGED);
    assert_eq!(text_of(&dir), "THE OLD TEXT");

    // A save that wrote the same text again changed nothing.
    fs::write(dir.join("a.txt"), "the old text").unwrap();
    over(&roots, "new", &read).unwrap();
    assert_eq!(text_of(&dir), "new");
}

#[test]
fn a_file_made_or_removed_since_is_a_change_too() {
    let (dir, roots) = setup("made-or-removed");
    let read = expectation(&roots, &roots[0].join("a.txt"));

    assert!(is_changed(
        &over(&roots, "new", &Expected::Missing).unwrap_err()
    ));
    assert_eq!(text_of(&dir), "the old text");

    fs::remove_file(dir.join("a.txt")).unwrap();
    assert!(is_changed(&over(&roots, "new", &read).unwrap_err()));
    assert!(names(&dir).is_empty());

    assert_eq!(
        expectation(&roots, &roots[0].join("a.txt")),
        Expected::Missing
    );
    over(&roots, "new", &Expected::Missing).unwrap();
    assert_eq!(text_of(&dir), "new");
}

#[test]
fn a_change_past_what_a_read_shows_is_seen_by_its_time() {
    let (dir, roots) = setup("long");
    let path = roots[0].join("a.txt");
    let mut long = vec![b'x'; MAX_FILE_BYTES as usize + 10];

    fs::write(&path, &long).unwrap();

    let read = expectation(&roots, &path);

    *long.last_mut().unwrap() = b'y';
    fs::write(&path, &long).unwrap();
    File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(5))
        .unwrap();

    assert!(is_changed(&over(&roots, "new", &read).unwrap_err()));
    assert_eq!(fs::read(dir.join("a.txt")).unwrap(), long);
}

#[test]
fn a_new_file_that_cannot_be_written_whole_is_removed() {
    let (dir, roots) = setup("create");
    let path = roots[0].join("new.txt");

    on_a_full_disk(3, || create(&roots, &path, b"a new text")).unwrap_err();
    assert_eq!(names(&dir), ["a.txt"]);

    create(&roots, &path, b"a new text").unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), "a new text");
}

#[test]
fn a_hard_linked_file_keeps_both_names_and_survives_a_full_disk() {
    let (dir, roots) = setup("linked");

    fs::hard_link(dir.join("a.txt"), dir.join("b.txt")).unwrap();

    for text in ["new", "a new text, and longer than the old"] {
        on_a_full_disk(2, || over(&roots, text, &Expected::Any)).unwrap_err();
        assert_eq!(text_of(&dir), "the old text");
    }

    over(&roots, "new", &Expected::Any).unwrap();
    assert_eq!(text_of(&dir), "new");
    assert_eq!(fs::read_to_string(dir.join("b.txt")).unwrap(), "new");
    assert_eq!(names(&dir), ["a.txt", "b.txt"]);
}

/// In place and by another file put under the name.
#[test]
fn a_save_at_the_last_moment_is_kept() {
    for renamed in [false, true] {
        let (dir, roots) = setup(&format!("last-moment-{renamed}"));
        let read = expectation(&roots, &roots[0].join("a.txt"));
        let folder = roots[0].clone();

        let error = with_saves(
            move |turn| match (turn, renamed) {
                (0, true) => save_by_rename(&folder, "saved by the person"),
                (0, false) => fs::write(folder.join("a.txt"), "saved by the person").unwrap(),
                _ => {}
            },
            || over(&roots, "new", &read),
        )
        .unwrap_err();

        assert!(is_changed(&error), "{error}");
        assert_eq!(error.to_string(), CHANGED);
        assert_eq!(text_of(&dir), "saved by the person");
        assert_eq!(names(&dir), ["a.txt"]);
    }
}

#[test]
fn the_newest_of_several_saves_stays() {
    for renamed in [false, true] {
        let (dir, roots) = setup(&format!("several-{renamed}"));
        let folder = roots[0].clone();

        let error = with_saves(
            move |turn| {
                if turn < 4 {
                    let text = format!("save {turn}");

                    if renamed {
                        save_by_rename(&folder, &text);
                    } else {
                        fs::write(folder.join("a.txt"), text).unwrap();
                    }
                }
            },
            || over(&roots, "new", &Expected::Any),
        )
        .unwrap_err();

        assert!(is_changed(&error), "{error}");
        assert_eq!(text_of(&dir), "save 3");
        assert_eq!(names(&dir), ["a.txt"]);
    }
}

/// A second write that judged the old text too, and comes in while the first one puts a save back.
#[test]
fn two_writes_at_once_do_not_lose_a_save() {
    let (dir, roots) = setup("two-writes");
    let read = expectation(&roots, &roots[0].join("a.txt"));
    let (go, ready) = std::sync::mpsc::channel::<()>();
    let (judged, has_judged) = std::sync::mpsc::channel::<()>();
    let (other_roots, other_read) = (roots.clone(), read.clone());
    let other = std::thread::spawn(move || {
        with_saves(
            move |turn| {
                if turn == 0 {
                    judged.send(()).unwrap();
                    ready.recv().unwrap();
                } else {
                    // Its text stays under the name while the first one looks again.
                    std::thread::sleep(std::time::Duration::from_millis(300));
                }
            },
            || over(&other_roots, "the other's", &other_read).unwrap_err(),
        )
    });

    has_judged.recv().unwrap();

    let folder = roots[0].clone();
    let error = with_saves(
        move |turn| {
            if turn == 0 {
                save_by_rename(&folder, "saved by the person");
            } else if turn == 1 {
                go.send(()).unwrap();
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
        },
        || over(&roots, "new", &read),
    )
    .unwrap_err();

    assert!(is_changed(&error), "{error}");
    assert!(is_changed(&other.join().unwrap()));
    assert_eq!(text_of(&dir), "saved by the person");
    assert_eq!(names(&dir), ["a.txt"]);
}

#[test]
fn a_save_that_cannot_go_back_is_named_and_not_removed() {
    let (dir, roots) = setup("not-back");
    let folder = roots[0].clone();
    let error = with_saves(
        move |turn| {
            if turn == 0 {
                fs::write(folder.join("a.txt"), "saved by the person").unwrap();
            } else {
                FAIL_EXCHANGE.with(|error| error.set(Some(5)));
            }
        },
        || over(&roots, "new", &Expected::Any),
    )
    .unwrap_err();

    FAIL_EXCHANGE.with(|error| error.set(None));

    let all = names(&dir);

    assert_eq!(all.len(), 2, "{all:?}");
    assert!(is_changed(&error));
    assert!(error.to_string().contains(&all[0]), "{error}: {all:?}");
    assert_eq!(
        fs::read_to_string(dir.join(&all[0])).unwrap(),
        "saved by the person"
    );
}

#[test]
fn a_name_that_may_not_change_has_its_file_written_in_place() {
    // Access denied and a mount of its own; on Windows a sharing violation.
    let codes: &[i32] = if cfg!(windows) { &[32] } else { &[1, 13, 16] };

    for code in codes {
        let (dir, roots) = setup(&format!("stays-{code}"));
        let read = expectation(&roots, &roots[0].join("a.txt"));

        with_exchange_error(*code, || over(&roots, "new", &read)).unwrap();
        assert_eq!(text_of(&dir), "new");
        assert_eq!(names(&dir), ["a.txt"]);

        // Judged again before that: a save made while the new text was staged stays.
        let read = expectation(&roots, &roots[0].join("a.txt"));
        let folder = roots[0].clone();
        let error = with_exchange_error(*code, || {
            with_saves(
                move |_| save_by_rename(&folder, "saved by the person"),
                || over(&roots, "newer", &read),
            )
        })
        .unwrap_err();

        assert!(is_changed(&error), "{error}");
        assert_eq!(text_of(&dir), "saved by the person");
        assert_eq!(names(&dir), ["a.txt"]);
    }
}

#[test]
fn a_flush_that_fails_leaves_the_old_text() {
    for linked in [false, true] {
        let (dir, roots) = setup(&format!("flush-{linked}"));

        if linked {
            fs::hard_link(dir.join("a.txt"), dir.join("b.txt")).unwrap();
        }

        FAIL_FLUSH.with(|fail| fail.set(true));

        let results = ["new", "a new text, and longer than the old"]
            .map(|text| (over(&roots, text, &Expected::Any).is_err(), text_of(&dir)));

        FAIL_FLUSH.with(|fail| fail.set(false));

        for (failed, text) in results {
            assert!(failed);
            assert_eq!(text, "the old text");
        }

        assert_eq!(names(&dir).len(), if linked { 2 } else { 1 });
    }
}

#[cfg(unix)]
mod unix {
    use super::*;
    use std::os::unix::fs::{symlink, MetadataExt, PermissionsExt};

    fn mode(path: &Path) -> u32 {
        fs::metadata(path).unwrap().mode() & 0o7777
    }

    #[test]
    fn a_file_removed_at_the_last_moment_is_not_made_again() {
        let (dir, roots) = setup("removed-late");
        let path = dir.join("a.txt");
        let error = with_saves(
            move |turn| {
                if turn == 0 {
                    fs::remove_file(&path).unwrap();
                }
            },
            || over(&roots, "new", &Expected::Any),
        )
        .unwrap_err();

        assert!(is_changed(&error), "{error}");
        assert!(names(&dir).is_empty());
    }

    #[test]
    fn a_link_put_there_at_the_last_moment_is_not_followed() {
        let (dir, roots) = setup("link-late");
        let outside = TestDir::new("replace-link-outside").canonical();

        fs::write(outside.join("theirs"), "theirs").unwrap();

        let (path, theirs) = (dir.join("a.txt"), outside.join("theirs"));
        let theirs_too = theirs.clone();

        with_saves(
            move |turn| {
                if turn == 0 {
                    fs::remove_file(&path).unwrap();
                    symlink(&theirs_too, &path).unwrap();
                }
            },
            || over(&roots, "new", &Expected::Any),
        )
        .unwrap_err();

        assert_eq!(fs::read_to_string(&theirs).unwrap(), "theirs");
        assert_eq!(fs::read_link(dir.join("a.txt")).unwrap(), theirs);
        assert_eq!(names(&dir), ["a.txt"]);
    }

    /// `flock` is per open file, so a lock of this process stands in for another's.
    #[test]
    fn a_write_waits_for_another_process_that_writes_in_the_folder() {
        let (dir, roots) = setup("folder-lock");
        let held = swap::lock_folder(&roots, &roots[0].join("a.txt")).unwrap();
        let writer = std::thread::spawn(move || over(&roots, "new", &Expected::Any));

        std::thread::sleep(std::time::Duration::from_millis(100));
        assert_eq!(text_of(&dir), "the old text");
        drop(held);
        writer.join().unwrap().unwrap();
        assert_eq!(text_of(&dir), "new");
    }

    #[test]
    fn the_permission_bits_stay() {
        let (dir, roots) = setup("mode");
        let path = dir.join("a.txt");

        for bits in [0o755, 0o600, 0o666] {
            fs::set_permissions(&path, fs::Permissions::from_mode(bits)).unwrap();
            over(&roots, "new", &Expected::Any).unwrap();
            assert_eq!(mode(&path), bits);
        }
    }

    #[test]
    fn a_folder_that_may_not_be_written_has_its_file_written_in_place() {
        let (dir, roots) = setup("closed");
        let folder = dir.join(".").canonicalize().unwrap();

        fs::set_permissions(&folder, fs::Permissions::from_mode(0o555)).unwrap();

        // Root may write any folder: there is nothing to see then.
        let closed = File::create(folder.join("probe")).is_err();
        let failed = on_a_full_disk(4, || over(&roots, "newer", &Expected::Any));
        let after_failure = text_of(&dir);
        let done = over(&roots, "new", &Expected::Any);

        fs::set_permissions(&folder, fs::Permissions::from_mode(0o755)).unwrap();

        if closed {
            failed.unwrap_err();
            assert_eq!(after_failure, "the old text");
            done.unwrap();
            assert_eq!(text_of(&dir), "new");
        }
    }

    #[test]
    fn a_file_that_may_not_be_written_is_refused() {
        let (dir, roots) = setup("read-only");
        let path = dir.join("a.txt");

        fs::set_permissions(&path, fs::Permissions::from_mode(0o444)).unwrap();

        if File::options().write(true).open(&path).is_err() {
            over(&roots, "new", &Expected::Any).unwrap_err();
            assert_eq!(text_of(&dir), "the old text");
        }
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn the_extended_attributes_stay() {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;

        let (dir, roots) = setup("attributes");
        let path = CString::new(dir.join("a.txt").as_os_str().as_bytes()).unwrap();
        let name = c"user.neore.test";
        // SAFETY: the names are NUL-terminated and the value's length is passed with it.
        let set = unsafe {
            #[cfg(target_os = "macos")]
            {
                libc::setxattr(
                    path.as_ptr(),
                    name.as_ptr(),
                    b"kept".as_ptr().cast(),
                    4,
                    0,
                    0,
                )
            }
            #[cfg(target_os = "linux")]
            {
                libc::setxattr(path.as_ptr(), name.as_ptr(), b"kept".as_ptr().cast(), 4, 0)
            }
        };

        // A file system without attributes (some temporary folders).
        if set != 0 {
            return;
        }

        over(&roots, "new", &Expected::Any).unwrap();

        let mut value = [0u8; 16];
        // SAFETY: as above, for a buffer that is written.
        let length = unsafe {
            #[cfg(target_os = "macos")]
            {
                libc::getxattr(
                    path.as_ptr(),
                    name.as_ptr(),
                    value.as_mut_ptr().cast(),
                    16,
                    0,
                    0,
                )
            }
            #[cfg(target_os = "linux")]
            {
                libc::getxattr(path.as_ptr(), name.as_ptr(), value.as_mut_ptr().cast(), 16)
            }
        };

        assert_eq!(&value[..length.max(0) as usize], b"kept");
    }

    /// `EINVAL`: a file system that cannot exchange two names.
    #[test]
    fn a_file_system_without_the_exchange_gets_a_rename() {
        let (dir, roots) = setup("no-exchange");
        let read = expectation(&roots, &roots[0].join("a.txt"));

        with_exchange_error(libc::EINVAL, || over(&roots, "new", &read)).unwrap();
        assert_eq!(text_of(&dir), "new");
        assert_eq!(names(&dir), ["a.txt"]);

        let folder = roots[0].clone();
        let error = with_exchange_error(libc::EINVAL, || {
            with_saves(
                move |_| save_by_rename(&folder, "saved by the person"),
                || over(&roots, "newer", &Expected::Any),
            )
        })
        .unwrap_err();

        assert!(is_changed(&error), "{error}");
        assert_eq!(text_of(&dir), "saved by the person");
        assert_eq!(names(&dir), ["a.txt"]);
    }

    /// Runs a system tool; `false` when it is missing or refuses (a file system without access lists).
    fn tool(program: &str, arguments: &[&str], path: &Path) -> bool {
        std::process::Command::new(program)
            .args(arguments)
            .arg(path)
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|status| status.success())
    }

    fn list_of(path: &Path) -> String {
        let (program, arguments): (_, &[&str]) = if cfg!(target_os = "macos") {
            ("/bin/ls", &["-le"])
        } else {
            ("getfacl", &["-cp"])
        };
        let output = std::process::Command::new(program)
            .args(arguments)
            .arg(path)
            .output()
            .unwrap();
        let text = String::from_utf8(output.stdout).unwrap();

        // `ls` prints the size and the time first.
        if cfg!(target_os = "macos") {
            text.lines().skip(1).collect::<Vec<_>>().join("\n")
        } else {
            text
        }
    }

    /// A folder can hand every new file an access list. The staged one must not let anyone in who could not read the old one.
    #[test]
    fn the_new_file_takes_no_access_list_from_its_folder() {
        let (dir, roots) = setup("folder-list");
        let path = dir.join("a.txt");

        fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();

        let listed = if cfg!(target_os = "macos") {
            tool(
                "/bin/chmod",
                &["+a", "everyone allow read,file_inherit"],
                &dir.join("."),
            )
        } else {
            tool("setfacl", &["-d", "-m", "u:65534:rwx"], &dir.join("."))
        };

        if !listed {
            return;
        }

        let before = list_of(&path);

        over(&roots, "new", &Expected::Any).unwrap();
        assert_eq!(list_of(&path), before);
        assert_eq!(mode(&path), 0o640);
    }

    #[test]
    fn the_files_own_access_list_stays() {
        let (dir, roots) = setup("own-list");
        let path = dir.join("a.txt");
        let listed = if cfg!(target_os = "macos") {
            tool("/bin/chmod", &["+a", "everyone allow execute"], &path)
        } else {
            tool("setfacl", &["-m", "u:65534:r--"], &path)
        };

        if !listed {
            return;
        }

        let before = list_of(&path);

        over(&roots, "new", &Expected::Any).unwrap();
        assert!(!before.is_empty());
        assert_eq!(list_of(&path), before);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_file_whose_list_denies_a_rename_is_written_in_place_and_nothing_is_left_beside_it() {
        for denied in ["file", "folder"] {
            let (dir, roots) = setup(&format!("deny-{denied}"));
            let (entry, on) = if denied == "file" {
                ("everyone deny delete", dir.join("a.txt"))
            } else {
                ("everyone deny delete_child", dir.join("."))
            };

            assert!(tool("/bin/chmod", &["+a", entry], &on));

            let result = over(&roots, "new", &Expected::Any);
            let all = names(&dir);
            let left: Vec<u64> = all
                .iter()
                .filter(|name| *name != "a.txt")
                .map(|name| fs::metadata(dir.join(name)).unwrap().len())
                .collect();

            assert!(tool("/bin/chmod", &["-N"], &on));
            result.unwrap();
            assert_eq!(text_of(&dir), "new");
            // A folder that lets nothing be removed keeps the staged file; it holds no text then.
            assert!(left.iter().all(|size| *size == 0), "{all:?} {left:?}");
            assert!(denied == "folder" || left.is_empty(), "{all:?}");
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_hidden_file_stays_hidden_and_keeps_the_day_it_was_made() {
        use std::os::darwin::fs::MetadataExt as _;

        let (dir, roots) = setup("looks");
        let path = dir.join("a.txt");
        let long_ago = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_577_836_800);

        // A time of writing before the day it was made moves that day back.
        File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(long_ago)
            .unwrap();
        assert!(tool("/usr/bin/chflags", &["hidden"], &path));
        over(&roots, "new", &Expected::Any).unwrap();

        let meta = fs::metadata(&path).unwrap();

        assert_eq!(meta.st_birthtime(), 1_577_836_800);
        assert_eq!(meta.st_flags() & 0x8000, 0x8000);
        assert!(meta.modified().unwrap() > long_ago + std::time::Duration::from_secs(1));
    }
}
