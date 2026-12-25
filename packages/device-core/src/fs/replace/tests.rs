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

/// Runs `act` with `save` made by someone else after the last look at the file.
fn with_a_save_in_between<T>(save: impl Fn() + 'static, act: impl FnOnce() -> T) -> T {
    BEFORE_SWAP.with(|hook| *hook.borrow_mut() = Some(Box::new(save)));

    let result = act();

    BEFORE_SWAP.with(|hook| *hook.borrow_mut() = None);
    result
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

/// In place and by another file put under the name, as editors save.
#[test]
fn a_save_at_the_last_moment_is_kept() {
    for renamed in [false, true] {
        let (dir, roots) = setup(&format!("last-moment-{renamed}"));
        let read = expectation(&roots, &roots[0].join("a.txt"));
        let path = dir.join("a.txt");
        let beside = dir.join("beside");

        let error = with_a_save_in_between(
            move || {
                if renamed {
                    fs::write(&beside, "saved by the person").unwrap();
                    fs::rename(&beside, &path).unwrap();
                } else {
                    fs::write(&path, "saved by the person").unwrap();
                }
            },
            || over(&roots, "new", &read),
        )
        .unwrap_err();

        assert!(is_changed(&error), "{error}");
        assert_eq!(text_of(&dir), "saved by the person");
        assert_eq!(names(&dir), ["a.txt"]);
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
        let error = with_a_save_in_between(
            move || fs::remove_file(&path).unwrap(),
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

        with_a_save_in_between(
            move || {
                fs::remove_file(&path).unwrap();
                symlink(&theirs_too, &path).unwrap();
            },
            || over(&roots, "new", &Expected::Any),
        )
        .unwrap_err();

        assert_eq!(fs::read_to_string(&theirs).unwrap(), "theirs");
        assert_eq!(fs::read_link(dir.join("a.txt")).unwrap(), theirs);
        assert_eq!(names(&dir), ["a.txt"]);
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
}
