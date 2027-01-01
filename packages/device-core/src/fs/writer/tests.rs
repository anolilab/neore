use super::*;
use crate::test_dir::TestDir;
use std::fs;
use std::os::unix::fs::{symlink, PermissionsExt};
use std::path::PathBuf;

/// `<scratch>/root` (canonical) beside `<scratch>/outside`, which holds a file nothing may touch.
struct Fixture {
    _dir: TestDir,
    outside: PathBuf,
    root: PathBuf,
}

fn fixture(name: &str) -> Fixture {
    let dir = TestDir::new(&format!("writer-{name}")).canonical();
    let root = dir.join("root");
    let outside = dir.join("outside");

    fs::create_dir_all(&root).unwrap();
    fs::create_dir_all(&outside).unwrap();
    fs::write(outside.join("keep.txt"), "untouched").unwrap();

    Fixture {
        _dir: dir,
        outside,
        root,
    }
}

fn outside_is_untouched(fixture: &Fixture) {
    assert_eq!(
        fs::read_to_string(fixture.outside.join("keep.txt")).unwrap(),
        "untouched"
    );
    assert_eq!(fs::read_dir(&fixture.outside).unwrap().count(), 1);
}

fn no_temp_left(dir: &Path) {
    let left: Vec<_> = fs::read_dir(dir)
        .unwrap()
        .filter_map(Result::ok)
        .filter(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .starts_with(".neore-restore-")
        })
        .collect();

    assert!(left.is_empty(), "a temp file was left behind");
}

#[test]
fn writes_a_file_and_the_folders_on_the_way() {
    let fixture = fixture("make");

    write_file(&fixture.root, "a/b/c.txt", b"hello", false, &Expect::Absent).unwrap();
    write_file(
        &fixture.root,
        "a/run.sh",
        b"#!/bin/sh\n",
        true,
        &Expect::Absent,
    )
    .unwrap();

    assert_eq!(fs::read(fixture.root.join("a/b/c.txt")).unwrap(), b"hello");
    // A new plain file is not executable, whatever the umask; a new executable one is `0755`.
    assert_eq!(
        fs::metadata(fixture.root.join("a/b/c.txt"))
            .unwrap()
            .permissions()
            .mode()
            & 0o111,
        0
    );
    assert_eq!(
        fs::metadata(fixture.root.join("a/run.sh"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o755
    );
    no_temp_left(&fixture.root.join("a"));
}

#[test]
fn a_replaced_file_keeps_its_permission_bits_and_changes_only_the_execute_bits() {
    let fixture = fixture("modes");
    let mode = |name: &str| {
        fs::metadata(fixture.root.join(name))
            .unwrap()
            .permissions()
            .mode()
            & 0o777
    };

    for (name, bits) in [
        ("private.txt", 0o600),
        ("shared.txt", 0o644),
        ("tool.sh", 0o755),
    ] {
        fs::write(fixture.root.join(name), "old").unwrap();
        fs::set_permissions(fixture.root.join(name), fs::Permissions::from_mode(bits)).unwrap();
    }

    write_file(&fixture.root, "private.txt", b"new", false, &Expect::Any).unwrap();
    write_file(&fixture.root, "shared.txt", b"new", true, &Expect::Any).unwrap();
    write_file(&fixture.root, "tool.sh", b"new", false, &Expect::Any).unwrap();

    // A private file stays private; an executable one gets the execute bit beside each read bit; and loses them when it is not.
    assert_eq!(mode("private.txt"), 0o600);
    assert_eq!(mode("shared.txt"), 0o755);
    assert_eq!(mode("tool.sh"), 0o644);

    write_file(&fixture.root, "private.txt", b"newer", true, &Expect::Any).unwrap();
    assert_eq!(mode("private.txt"), 0o700);
}

#[test]
fn replaces_a_file_whose_identity_is_the_expected_one() {
    let fixture = fixture("replace");

    fs::write(fixture.root.join("f.txt"), "old").unwrap();

    let stamp = stat(&fixture.root, "f.txt").unwrap().unwrap();

    write_file(&fixture.root, "f.txt", b"new", false, &Expect::Is(stamp)).unwrap();

    assert_eq!(
        fs::read_to_string(fixture.root.join("f.txt")).unwrap(),
        "new"
    );
}

#[test]
fn a_file_that_changed_since_it_was_read_is_left_alone() {
    let fixture = fixture("changed");

    fs::write(fixture.root.join("f.txt"), "old").unwrap();

    let stamp = stat(&fixture.root, "f.txt").unwrap().unwrap();

    fs::write(fixture.root.join("f.txt"), "someone typed more").unwrap();

    assert_eq!(
        write_file(&fixture.root, "f.txt", b"new", false, &Expect::Is(stamp)),
        Err(WriteError::Changed)
    );
    assert_eq!(
        write_file(&fixture.root, "f.txt", b"new", false, &Expect::Absent),
        Err(WriteError::Changed)
    );
    assert_eq!(
        fs::read_to_string(fixture.root.join("f.txt")).unwrap(),
        "someone typed more"
    );
    no_temp_left(&fixture.root);
}

#[test]
fn a_link_in_the_middle_of_the_path_is_refused_and_nothing_is_written_through_it() {
    let fixture = fixture("middle");

    symlink(&fixture.outside, fixture.root.join("inner")).unwrap();

    for result in [
        write_file(
            &fixture.root,
            "inner/x.txt",
            b"escaped",
            false,
            &Expect::Any,
        ),
        write_file(
            &fixture.root,
            "inner/deeper/x.txt",
            b"escaped",
            false,
            &Expect::Any,
        ),
        write_link(&fixture.root, "inner/l", "target", &Expect::Any),
        remove(&fixture.root, "inner/keep.txt", &Expect::Any),
    ] {
        assert_eq!(result, Err(WriteError::Outside));
    }

    assert_eq!(
        stat(&fixture.root, "inner/keep.txt"),
        Err(WriteError::Outside)
    );
    outside_is_untouched(&fixture);
}

#[test]
fn a_link_at_the_leaf_is_replaced_never_followed() {
    let fixture = fixture("leaf");

    symlink(
        fixture.outside.join("keep.txt"),
        fixture.root.join("leaf.txt"),
    )
    .unwrap();
    write_file(&fixture.root, "leaf.txt", b"inside", false, &Expect::Any).unwrap();

    assert!(fs::symlink_metadata(fixture.root.join("leaf.txt"))
        .unwrap()
        .is_file());
    assert_eq!(
        fs::read_to_string(fixture.root.join("leaf.txt")).unwrap(),
        "inside"
    );
    outside_is_untouched(&fixture);
}

#[test]
fn removing_a_link_removes_the_link_and_not_what_it_points_to() {
    let fixture = fixture("remove-link");

    symlink(fixture.outside.join("keep.txt"), fixture.root.join("l")).unwrap();
    remove(&fixture.root, "l", &Expect::Any).unwrap();

    assert!(fs::symlink_metadata(fixture.root.join("l")).is_err());
    outside_is_untouched(&fixture);
}

#[test]
fn a_folder_swapped_for_a_link_after_the_plan_is_refused() {
    let fixture = fixture("swap");

    fs::create_dir(fixture.root.join("dir")).unwrap();
    fs::write(fixture.root.join("dir/f.txt"), "old").unwrap();

    let stamp = stat(&fixture.root, "dir/f.txt").unwrap().unwrap();

    fs::remove_dir_all(fixture.root.join("dir")).unwrap();
    symlink(&fixture.outside, fixture.root.join("dir")).unwrap();

    assert_eq!(
        write_file(
            &fixture.root,
            "dir/f.txt",
            b"new",
            false,
            &Expect::Is(stamp)
        ),
        Err(WriteError::Outside)
    );
    outside_is_untouched(&fixture);
}

#[test]
fn a_root_reached_through_a_link_is_refused() {
    let fixture = fixture("root-link");
    let alias = fixture.root.parent().unwrap().join("alias");

    symlink(&fixture.root, &alias).unwrap();

    assert_eq!(
        write_file(&alias, "f.txt", b"x", false, &Expect::Any),
        Err(WriteError::Outside)
    );
    assert!(!fixture.root.join("f.txt").exists());
}

#[test]
fn a_file_where_a_folder_is_needed_is_refused() {
    let fixture = fixture("not-a-folder");

    fs::write(fixture.root.join("plain"), "x").unwrap();

    assert_eq!(
        write_file(&fixture.root, "plain/f.txt", b"x", false, &Expect::Any),
        Err(WriteError::Outside)
    );
}

#[test]
fn a_path_that_is_not_plain_text_is_refused_before_the_disk_is_touched() {
    let fixture = fixture("paths");

    for rel in [
        "",
        "..",
        "../x",
        "a/../../x",
        "/abs",
        "a//b",
        "./a",
        "a\\b",
        "c:x",
        "a\0b",
    ] {
        assert_eq!(
            write_file(&fixture.root, rel, b"x", false, &Expect::Any),
            Err(WriteError::Path),
            "{rel:?}"
        );
    }

    assert!(fs::read_dir(&fixture.root).unwrap().next().is_none());
}

#[test]
fn git_folders_and_credential_names_are_never_written_or_removed() {
    let fixture = fixture("secrets");

    fs::create_dir(fixture.root.join(".git")).unwrap();

    for rel in [
        ".git/config",
        "sub/.GIT/hooks/pre-commit",
        ".env",
        ".env.local",
        "k/server.pem",
        "id_rsa",
        ".ssh/authorized_keys",
        "x/credentials.json",
    ] {
        assert_eq!(
            write_file(&fixture.root, rel, b"x", false, &Expect::Any),
            Err(WriteError::Secret),
            "{rel}"
        );
        assert_eq!(
            write_link(&fixture.root, rel, "t", &Expect::Any),
            Err(WriteError::Secret),
            "{rel}"
        );
        assert_eq!(
            remove(&fixture.root, rel, &Expect::Any),
            Err(WriteError::Secret),
            "{rel}"
        );
    }

    assert!(fs::read_dir(fixture.root.join(".git"))
        .unwrap()
        .next()
        .is_none());
}

#[test]
fn a_link_is_recorded_as_text_and_a_target_that_leaves_the_folder_is_still_only_a_link() {
    let fixture = fixture("link");

    write_link(
        &fixture.root,
        "d/l",
        "../../outside/keep.txt",
        &Expect::Absent,
    )
    .unwrap();

    assert_eq!(
        fs::read_link(fixture.root.join("d/l")).unwrap(),
        PathBuf::from("../../outside/keep.txt")
    );
    // A later write below that link is refused: it is a link, whatever it points at.
    assert_eq!(
        write_file(&fixture.root, "d/l/x", b"x", false, &Expect::Any),
        Err(WriteError::Outside)
    );
    assert_eq!(
        write_link(&fixture.root, "d/l2", "", &Expect::Any),
        Err(WriteError::Path)
    );
    outside_is_untouched(&fixture);
}

#[test]
fn removal_keeps_a_folder_and_a_missing_name_is_done() {
    let fixture = fixture("remove");

    fs::create_dir(fixture.root.join("dir")).unwrap();
    fs::write(fixture.root.join("dir/f.txt"), "x").unwrap();

    assert_eq!(
        remove(&fixture.root, "dir", &Expect::Any),
        Err(WriteError::Io)
    );
    assert_eq!(remove(&fixture.root, "gone.txt", &Expect::Any), Ok(()));
    assert_eq!(
        remove(&fixture.root, "gone/deeper.txt", &Expect::Any),
        Ok(())
    );
    assert_eq!(
        remove(
            &fixture.root,
            "gone.txt",
            &Expect::Is(stat(&fixture.root, "dir/f.txt").unwrap().unwrap())
        ),
        Err(WriteError::Changed)
    );

    remove(&fixture.root, "dir/f.txt", &Expect::Any).unwrap();
    // Not empty yet (a folder that holds something stays); empty now.
    fs::write(fixture.root.join("dir/keep"), "x").unwrap();
    assert_eq!(remove_empty_dir(&fixture.root, "dir"), Ok(()));
    assert!(fixture.root.join("dir").exists());
    fs::remove_file(fixture.root.join("dir/keep")).unwrap();
    assert_eq!(remove_empty_dir(&fixture.root, "dir"), Ok(()));
    assert!(!fixture.root.join("dir").exists());
}

/// The stamp crosses the napi seam as JSON text: `apps/desktop/src/acp/checkpoints/writer.test.ts` pins the same literal on the TypeScript side.
#[test]
fn a_stamp_has_the_json_shape_the_desktop_writes() {
    let text = r#"{"dev":"1","ino":"2","kind":"file","mtimeNs":"3","size":4}"#;
    let stamp: Stamp = serde_json::from_str(text).unwrap();

    assert_eq!(
        stamp,
        Stamp {
            dev: "1".into(),
            ino: "2".into(),
            kind: StampKind::File,
            mtime_ns: "3".into(),
            size: 4,
        }
    );
    assert_eq!(serde_json::to_string(&stamp).unwrap(), text);
}

/// Runs `work` with a save that lands at `step` of the install: the one thing the writer cannot be timed against from outside.
fn with_save_at<R>(
    step: &'static str,
    path: PathBuf,
    content: &'static str,
    work: impl FnOnce() -> R,
) -> R {
    super::unix::HOOKS.with(|hooks| {
        hooks
            .borrow_mut()
            .insert(step, Box::new(move || fs::write(&path, content).unwrap()));
    });

    let result = work();

    super::unix::HOOKS.with(|hooks| hooks.borrow_mut().clear());

    result
}

#[test]
fn a_name_made_after_the_last_look_is_never_replaced() {
    let fixture = fixture("race-absent");
    let target = fixture.root.join("new.txt");

    let result = with_save_at("before_link", target.clone(), "saved by the person", || {
        write_file(
            &fixture.root,
            "new.txt",
            b"restored",
            false,
            &Expect::Absent,
        )
    });

    assert_eq!(result, Err(WriteError::Changed));
    assert_eq!(fs::read_to_string(&target).unwrap(), "saved by the person");
    no_temp_left(&fixture.root);
}

#[test]
fn a_save_that_lands_while_the_old_file_is_being_replaced_is_kept() {
    let fixture = fixture("race-replace");
    let target = fixture.root.join("f.txt");

    fs::write(&target, "old").unwrap();

    let stamp = stat(&fixture.root, "f.txt").unwrap().unwrap();
    let result = with_save_at("after_aside", target.clone(), "saved by the person", || {
        write_file(
            &fixture.root,
            "f.txt",
            b"restored",
            false,
            &Expect::Is(stamp),
        )
    });

    assert_eq!(result, Err(WriteError::Changed));
    assert_eq!(fs::read_to_string(&target).unwrap(), "saved by the person");
    no_temp_left(&fixture.root);
}

#[test]
fn a_save_that_lands_while_a_file_is_being_removed_is_kept() {
    let fixture = fixture("race-remove");
    let target = fixture.root.join("f.txt");

    fs::write(&target, "old").unwrap();

    let stamp = stat(&fixture.root, "f.txt").unwrap().unwrap();

    // The identity is read after the file is moved aside: an edit made before it shows as a changed file, which goes back under its name.
    fs::write(&target, "edited since it was read, so longer").unwrap();
    assert_eq!(
        remove(&fixture.root, "f.txt", &Expect::Is(stamp.clone())),
        Err(WriteError::Changed)
    );
    assert_eq!(
        fs::read_to_string(&target).unwrap(),
        "edited since it was read, so longer"
    );
    no_temp_left(&fixture.root);

    // A name saved after the old file went aside is the person's, and stays.
    let fresh = stat(&fixture.root, "f.txt").unwrap().unwrap();
    let result = with_save_at("after_aside", target.clone(), "saved by the person", || {
        remove(&fixture.root, "f.txt", &Expect::Is(fresh.clone()))
    });

    assert_eq!(result, Ok(()));
    assert_eq!(
        fs::read_to_string(&target).unwrap_or_default(),
        "saved by the person"
    );
}

#[test]
fn a_link_is_not_made_over_a_name_taken_after_the_last_look() {
    let fixture = fixture("race-link");
    let target = fixture.root.join("l");

    let result = with_save_at("before_link", target.clone(), "saved by the person", || {
        write_link(&fixture.root, "l", "somewhere", &Expect::Absent)
    });

    assert_eq!(result, Err(WriteError::Changed));
    assert_eq!(fs::read_to_string(&target).unwrap(), "saved by the person");
}

/// A source folder and a destination folder, both real, beside a folder nothing may touch.
fn pair(name: &str) -> (Fixture, PathBuf) {
    let fixture = fixture(name);
    let to = fixture.root.parent().unwrap().join("to");

    fs::create_dir_all(&to).unwrap();

    (fixture, to)
}

fn bits(path: &Path) -> u32 {
    fs::symlink_metadata(path).unwrap().permissions().mode() & 0o777
}

#[test]
fn a_copy_keeps_the_bytes_and_the_mode_and_makes_the_folders_on_the_way() {
    let (fixture, to) = pair("copy-modes");
    let from = &fixture.root;

    fs::create_dir_all(from.join("d/e")).unwrap();

    for (name, mode) in [
        ("private.txt", 0o600),
        ("plain.txt", 0o644),
        ("d/e/run.sh", 0o755),
    ] {
        fs::write(from.join(name), format!("bytes of {name}\n\0\u{ff}")).unwrap();
        fs::set_permissions(from.join(name), fs::Permissions::from_mode(mode)).unwrap();

        let seen = copy(from, &to, name, None).unwrap();

        assert_eq!(seen.kind, StampKind::File);
        assert_eq!(seen.mode, mode);
        assert_eq!(
            fs::read(to.join(name)).unwrap(),
            fs::read(from.join(name)).unwrap()
        );
        assert_eq!(bits(&to.join(name)), mode, "{name}");
        assert_eq!(observe(&to, name).unwrap().unwrap(), seen);
    }

    // A file already there (a tracked file the folder changed) is replaced and takes the source's bits, not its own.
    fs::write(to.join("plain.txt"), "old").unwrap();
    fs::set_permissions(to.join("plain.txt"), fs::Permissions::from_mode(0o666)).unwrap();
    copy(from, &to, "plain.txt", None).unwrap();
    assert_eq!(bits(&to.join("plain.txt")), 0o644);
    no_temp_left(&to);
    no_temp_left(&to.join("d/e"));
}

#[test]
fn a_folder_a_copy_makes_keeps_its_source_mode_and_one_that_exists_is_left_alone() {
    let (fixture, to) = pair("copy-folder-modes");
    let from = &fixture.root;

    fs::create_dir_all(from.join("private/inner")).unwrap();
    fs::create_dir_all(from.join("shared")).unwrap();
    fs::create_dir_all(to.join("shared")).unwrap();
    fs::set_permissions(from.join("private"), fs::Permissions::from_mode(0o700)).unwrap();
    fs::set_permissions(
        from.join("private/inner"),
        fs::Permissions::from_mode(0o750),
    )
    .unwrap();
    fs::set_permissions(from.join("shared"), fs::Permissions::from_mode(0o700)).unwrap();
    fs::set_permissions(to.join("shared"), fs::Permissions::from_mode(0o755)).unwrap();
    fs::write(from.join("private/inner/a.txt"), "a").unwrap();
    symlink("a.txt", from.join("private/inner/l")).unwrap();
    fs::write(from.join("shared/b.txt"), "b").unwrap();

    copy(from, &to, "private/inner/a.txt", None).unwrap();
    // The folder is made already: a link in it keeps what the first file gave it.
    copy(from, &to, "private/inner/l", None).unwrap();
    copy(from, &to, "shared/b.txt", None).unwrap();

    assert_eq!(bits(&to.join("private")), 0o700);
    assert_eq!(bits(&to.join("private/inner")), 0o750);
    assert_eq!(bits(&to.join("shared")), 0o755);

    // A link as the first thing in a folder makes the folder the same way.
    fs::create_dir_all(from.join("only-links")).unwrap();
    fs::set_permissions(from.join("only-links"), fs::Permissions::from_mode(0o700)).unwrap();
    symlink("x", from.join("only-links/l")).unwrap();
    copy(from, &to, "only-links/l", None).unwrap();
    assert_eq!(bits(&to.join("only-links")), 0o700);
}

#[test]
fn a_copy_makes_a_link_a_link_and_a_dangling_link_too() {
    let (fixture, to) = pair("copy-links");
    let from = &fixture.root;

    symlink("a.txt", from.join("rel")).unwrap();
    symlink("/nowhere/at/all", from.join("dangling")).unwrap();

    for name in ["rel", "dangling"] {
        let seen = copy(from, &to, name, None).unwrap();

        assert_eq!(seen.kind, StampKind::Link);
        assert_eq!(
            fs::read_link(to.join(name)).unwrap(),
            fs::read_link(from.join(name)).unwrap()
        );
        assert_eq!(observe(&to, name).unwrap().unwrap(), seen);
    }

    // A file standing in the destination where the link goes is replaced by it.
    fs::write(to.join("file-then-link"), "x").unwrap();
    symlink("t", from.join("file-then-link")).unwrap();
    copy(from, &to, "file-then-link", None).unwrap();
    assert!(fs::symlink_metadata(to.join("file-then-link"))
        .unwrap()
        .file_type()
        .is_symlink());
}

#[test]
fn no_link_is_followed_in_the_source_or_the_destination() {
    let (fixture, to) = pair("copy-confined");
    let from = &fixture.root;

    // A source folder that is a link to the folder nothing may touch.
    symlink(&fixture.outside, from.join("inner")).unwrap();
    assert_eq!(
        copy(from, &to, "inner/keep.txt", None),
        Err(WriteError::Outside)
    );
    assert_eq!(observe(from, "inner/keep.txt"), Err(WriteError::Outside));
    assert!(!to.join("inner").exists());

    // A destination folder that is a link: nothing is written through it.
    fs::write(from.join("x.txt"), "payload").unwrap();
    fs::create_dir_all(from.join("d")).unwrap();
    fs::write(from.join("d/y.txt"), "payload").unwrap();
    symlink(&fixture.outside, to.join("d")).unwrap();
    assert_eq!(copy(from, &to, "d/y.txt", None), Err(WriteError::Outside));
    outside_is_untouched(&fixture);

    // The leaf is a link in the destination: it is replaced, never written through.
    symlink(fixture.outside.join("keep.txt"), to.join("x.txt")).unwrap();
    copy(from, &to, "x.txt", None).unwrap();
    assert_eq!(fs::read(to.join("x.txt")).unwrap(), b"payload");
    outside_is_untouched(&fixture);

    // A destination root reached through a link is refused.
    let linked = fixture.root.parent().unwrap().join("linked");

    symlink(&to, &linked).unwrap();
    assert_eq!(copy(from, &linked, "x.txt", None), Err(WriteError::Outside));
    assert_eq!(copy(&linked, &to, "x.txt", None), Err(WriteError::Outside));
}

#[test]
fn a_copy_refuses_what_is_not_a_plain_file_or_link() {
    let (fixture, to) = pair("copy-refused");
    let from = &fixture.root;

    fs::create_dir_all(from.join("folder")).unwrap();
    fs::write(from.join("one.txt"), "one").unwrap();
    fs::hard_link(from.join("one.txt"), from.join("two.txt")).unwrap();

    let fifo = std::ffi::CString::new(from.join("pipe").to_str().unwrap()).unwrap();

    // SAFETY: a NUL-terminated path in a scratch folder.
    assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);

    for name in ["folder", "two.txt", "pipe", "missing.txt"] {
        assert_eq!(
            copy(from, &to, name, None),
            Err(WriteError::Changed),
            "{name}"
        );
        assert!(!to.join(name).exists(), "{name}");
    }

    assert!(observe(from, "two.txt").unwrap().unwrap().hard_linked);
    assert_eq!(
        observe(from, "folder").unwrap().unwrap().kind,
        StampKind::Dir
    );
    assert_eq!(
        observe(from, "pipe").unwrap().unwrap().kind,
        StampKind::Other
    );
    assert_eq!(observe(from, "missing.txt").unwrap(), None);
    assert_eq!(observe(from, "missing/deeper.txt").unwrap(), None);

    // Credential names and `.git` are never copied; a path that is not plain is refused before the disk is touched.
    for name in [".env", "k.pem", ".git/config", "../x", "/abs", "a//b"] {
        assert!(
            matches!(
                copy(from, &to, name, None),
                Err(WriteError::Secret | WriteError::Path)
            ),
            "{name}"
        );
    }

    // Past the cap a file is refused before it is read (a sparse file costs nothing).
    let big = fs::File::create(from.join("big.bin")).unwrap();

    big.set_len(COPY_MAX_BYTES + 1).unwrap();
    assert_eq!(copy(from, &to, "big.bin", None), Err(WriteError::TooLarge));
    assert!(!to.join("big.bin").exists());
    no_temp_left(&to);
}

#[test]
fn an_observation_digests_the_bytes_and_a_links_target() {
    let (fixture, _to) = pair("observe");

    fs::write(fixture.root.join("a.txt"), "abc").unwrap();
    symlink("abc", fixture.root.join("l")).unwrap();

    let file = observe(&fixture.root, "a.txt").unwrap().unwrap();
    let link = observe(&fixture.root, "l").unwrap().unwrap();

    // SHA-256 of "abc".
    assert_eq!(
        file.sha256,
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
    assert_eq!(file.size, 3);
    assert_eq!(link.sha256, file.sha256);
    assert_eq!(link.kind, StampKind::Link);
    assert_eq!(serde_json::to_value(&file).unwrap()["hardLinked"], false);
}

fn look_of(path: &Path) -> SourceLook {
    use std::os::unix::fs::MetadataExt;

    let meta = fs::symlink_metadata(path).unwrap();

    SourceLook {
        ino: meta.ino().to_string(),
        mode: meta.mode() & 0o777,
        mtime_ns: (i128::from(meta.mtime()) * 1_000_000_000 + i128::from(meta.mtime_nsec()))
            .to_string(),
        size: meta.size(),
    }
}

#[test]
fn a_copy_bound_to_a_look_takes_only_the_file_the_plan_saw() {
    let (fixture, to) = pair("copy-look");
    let from = &fixture.root;

    fs::write(from.join("a.txt"), "one\n").unwrap();

    let look = look_of(&from.join("a.txt"));

    copy(from, &to, "a.txt", Some(&look)).unwrap();

    // Same size, another file under the name: a different inode and time.
    fs::write(from.join("other.txt"), "two\n").unwrap();
    fs::rename(from.join("other.txt"), from.join("a.txt")).unwrap();
    fs::remove_file(to.join("a.txt")).unwrap();
    assert_eq!(
        copy(from, &to, "a.txt", Some(&look)),
        Err(WriteError::Changed)
    );
    assert!(!to.join("a.txt").exists());

    // Edited in place: the time moves, or at least the size does.
    fs::write(from.join("b.txt"), "x\n").unwrap();

    let before = look_of(&from.join("b.txt"));

    fs::write(from.join("b.txt"), "longer than before\n").unwrap();
    assert_eq!(
        copy(from, &to, "b.txt", Some(&before)),
        Err(WriteError::Changed)
    );

    // A mode change alone is a change too.
    fs::set_permissions(from.join("a.txt"), fs::Permissions::from_mode(0o600)).unwrap();
    assert_eq!(
        copy(from, &to, "a.txt", Some(&look_of_with_mode(from, 0o644))),
        Err(WriteError::Changed)
    );
}

fn look_of_with_mode(root: &Path, mode: u32) -> SourceLook {
    SourceLook {
        mode,
        ..look_of(&root.join("a.txt"))
    }
}

/// The app stops at `step` of the work: what is on the disk then is what a crash leaves, since nothing of the writer cleans up on the way out.
fn stopped_at(step: &'static str, work: impl FnOnce()) {
    super::unix::HOOKS.with(|hooks| {
        hooks
            .borrow_mut()
            .insert(step, Box::new(move || std::panic::panic_any(step)));
    });

    let stopped = std::panic::catch_unwind(std::panic::AssertUnwindSafe(work));

    super::unix::HOOKS.with(|hooks| hooks.borrow_mut().clear());

    // Another panic of the work, a failed `unwrap` in the writer say, is not the stop.
    let at = stopped
        .expect_err("the step was never reached")
        .downcast_ref::<&str>()
        .copied();

    assert_eq!(at, Some(step));
}

/// The leftover that holds this text.
fn aside_of(dir: &Path, text: &str) -> PathBuf {
    asides(dir)
        .into_iter()
        .find(|path| fs::read_to_string(path).unwrap() == text)
        .unwrap()
}

fn asides(dir: &Path) -> Vec<PathBuf> {
    let mut found: Vec<_> = fs::read_dir(dir)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| {
            path.file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with(".neore-restore-")
        })
        .collect();

    found.sort();
    found
}

/// `f.txt` with the text `old`, its stamp, and a replacement of it by `restored` that was cut off after it went aside.
fn cut_off_replace(name: &str) -> (Fixture, Expect, Stamp) {
    let fixture = fixture(name);

    fs::write(fixture.root.join("f.txt"), "old").unwrap();

    let stamp = stat(&fixture.root, "f.txt").unwrap().unwrap();
    let expect = Expect::Is(stamp.clone());

    stopped_at("after_aside", || {
        let _ = write_file(&fixture.root, "f.txt", b"restored", false, &expect);
    });
    assert!(!fixture.root.join("f.txt").exists());

    (fixture, expect, stamp)
}

#[test]
fn a_replace_that_was_cut_off_is_taken_back_and_can_be_done_again() {
    let (fixture, expect, stamp) = cut_off_replace("cut-replace");

    // Without it the name stays missing: there is nothing to replace.
    assert_eq!(
        write_file(&fixture.root, "f.txt", b"restored", false, &expect),
        Err(WriteError::Changed)
    );

    assert_eq!(
        put_back_cut_off(&fixture.root, "f.txt", &stamp, true),
        Ok(true)
    );
    assert_eq!(stat(&fixture.root, "f.txt").unwrap(), Some(stamp.clone()));
    assert_eq!(
        fs::read_to_string(fixture.root.join("f.txt")).unwrap(),
        "old"
    );
    // Again, as after a stop right behind it: the name is there, so nothing happens.
    assert_eq!(
        put_back_cut_off(&fixture.root, "f.txt", &stamp, true),
        Ok(false)
    );

    assert_eq!(
        write_file(&fixture.root, "f.txt", b"restored", false, &expect),
        Ok(())
    );
    assert_eq!(
        fs::read_to_string(fixture.root.join("f.txt")).unwrap(),
        "restored"
    );
}

#[test]
fn a_removal_that_was_cut_off_is_taken_back_and_can_be_done_again() {
    let fixture = fixture("cut-remove");

    fs::create_dir(fixture.root.join("sub")).unwrap();
    symlink("nowhere", fixture.root.join("sub/l")).unwrap();

    let stamp = stat(&fixture.root, "sub/l").unwrap().unwrap();
    let expect = Expect::Is(stamp.clone());

    stopped_at("after_aside", || {
        let _ = remove(&fixture.root, "sub/l", &expect);
    });
    assert_eq!(stat(&fixture.root, "sub/l").unwrap(), None);
    assert_eq!(asides(&fixture.root.join("sub")).len(), 1);

    assert_eq!(
        put_back_cut_off(&fixture.root, "sub/l", &stamp, false),
        Ok(true)
    );
    // The link itself, not what it names.
    assert_eq!(
        fs::read_link(fixture.root.join("sub/l")).unwrap(),
        PathBuf::from("nowhere")
    );
    assert_eq!(remove(&fixture.root, "sub/l", &expect), Ok(()));
    no_temp_left(&fixture.root.join("sub"));
}

#[test]
fn a_file_saved_under_the_name_since_is_never_replaced_by_the_one_aside() {
    let (fixture, _, stamp) = cut_off_replace("cut-saved");
    let target = fixture.root.join("f.txt");

    // Saved between the look and the rename.
    let result = with_save_at("before_link", target.clone(), "saved by the person", || {
        put_back_cut_off(&fixture.root, "f.txt", &stamp, true)
    });

    assert_eq!(result, Ok(false));
    assert_eq!(fs::read_to_string(&target).unwrap(), "saved by the person");

    let left = asides(&fixture.root);

    // Saved before it.
    assert_eq!(
        put_back_cut_off(&fixture.root, "f.txt", &stamp, true),
        Ok(false)
    );
    assert_eq!(fs::read_to_string(&target).unwrap(), "saved by the person");
    assert_eq!(asides(&fixture.root), left);
}

#[test]
fn only_a_leftover_of_this_writer_that_is_the_captured_file_is_put_back() {
    let (fixture, _, stamp) = cut_off_replace("cut-others");
    let aside = asides(&fixture.root)
        .into_iter()
        .find(|path| fs::read_to_string(path).unwrap() == "old")
        .unwrap();
    let missing = |stamp: &Stamp| {
        let left = asides(&fixture.root);

        assert_eq!(
            put_back_cut_off(&fixture.root, "f.txt", stamp, true),
            Ok(false)
        );
        assert!(!fixture.root.join("f.txt").exists());
        assert_eq!(asides(&fixture.root), left);
    };

    // Another file.
    missing(&Stamp {
        ino: "1".to_owned(),
        ..stamp.clone()
    });
    missing(&Stamp {
        kind: StampKind::Link,
        ..stamp.clone()
    });

    // The captured file under a name this writer does not make.
    for name in [
        ".neore-restore-1-2",
        ".neore-restore-1-2-3-4",
        ".neore-restore-1--3",
        ".neore-restore-1-2-x",
        "neore-restore-1-2-3",
        "f.txt.bak",
    ] {
        fs::rename(&aside, fixture.root.join(name)).unwrap();
        missing(&stamp);
        fs::rename(fixture.root.join(name), &aside).unwrap();
    }

    // In another folder.
    fs::create_dir(fixture.root.join("sub")).unwrap();
    fs::rename(&aside, fixture.root.join("sub/.neore-restore-1-2-3")).unwrap();
    missing(&stamp);
    fs::rename(fixture.root.join("sub/.neore-restore-1-2-3"), &aside).unwrap();
}

#[test]
fn a_file_that_changed_aside_goes_back_with_its_newer_text_and_is_told() {
    // As this version names the two leftovers, and as an earlier one did: with a new time for each.
    for is_earlier in [false, true] {
        let (fixture, _, stamp) = cut_off_replace("cut-changed");
        let target = fixture.root.join("f.txt");
        let mut aside = aside_of(&fixture.root, "old");

        if is_earlier {
            let name = |name: &str| fixture.root.join(name);

            fs::rename(
                aside_of(&fixture.root, "restored"),
                name(".neore-restore-7-4-111"),
            )
            .unwrap();
            fs::rename(&aside, name(".neore-restore-7-5-222")).unwrap();
            aside = name(".neore-restore-7-5-222");
        }

        // By a program that still had it open.
        fs::write(&aside, "old, and more").unwrap();

        assert_eq!(
            put_back_cut_off(&fixture.root, "f.txt", &stamp, true),
            Err(WriteError::Changed)
        );
        assert_eq!(fs::read_to_string(&target).unwrap(), "old, and more");
        assert!(!aside.exists());
        // Asked again, there is nothing left to put back.
        assert_eq!(
            put_back_cut_off(&fixture.root, "f.txt", &stamp, true),
            Ok(false)
        );
    }
}

#[test]
fn a_file_that_was_to_be_removed_and_changed_aside_is_told_and_stays_there() {
    let fixture = fixture("cut-remove-changed");

    fs::write(fixture.root.join("f.txt"), "old").unwrap();

    let stamp = stat(&fixture.root, "f.txt").unwrap().unwrap();

    stopped_at("after_aside", || {
        let _ = remove(&fixture.root, "f.txt", &Expect::Is(stamp.clone()));
    });

    let aside = aside_of(&fixture.root, "old");

    fs::write(&aside, "old, and more").unwrap();

    assert_eq!(
        put_back_cut_off(&fixture.root, "f.txt", &stamp, false),
        Err(WriteError::Changed)
    );
    assert!(!fixture.root.join("f.txt").exists());
    assert_eq!(fs::read_to_string(&aside).unwrap(), "old, and more");
}

#[test]
fn a_file_that_was_found_and_may_not_go_back_has_a_word_of_its_own() {
    let (fixture, _, stamp) = cut_off_replace("cut-read-only");

    fs::set_permissions(&fixture.root, fs::Permissions::from_mode(0o555)).unwrap();

    // The super-user may write anywhere: nothing to see then.
    let is_free = fs::write(fixture.root.join("probe"), "").is_ok();
    let found = put_back_cut_off(&fixture.root, "f.txt", &stamp, true);
    // A name that nothing is aside for.
    let none = put_back_cut_off(
        &fixture.root,
        "g.txt",
        &Stamp {
            ino: "1".to_owned(),
            ..stamp.clone()
        },
        true,
    );

    fs::set_permissions(&fixture.root, fs::Permissions::from_mode(0o755)).unwrap();

    if !is_free {
        // Not `denied`: that leaves a row, and the end of the restore would take away the way to put this file back.
        assert_eq!(found.map_err(WriteError::phrase), Err("aside_denied"));
        assert_eq!(none, Ok(false));
        assert_eq!(asides(&fixture.root).len(), 2);
        assert_eq!(
            put_back_cut_off(&fixture.root, "f.txt", &stamp, true),
            Ok(true)
        );
    }
}

#[test]
fn a_file_that_changed_aside_stays_there_when_the_new_one_had_been_in_place() {
    let (fixture, _, stamp) = cut_off_replace("cut-changed-placed");
    let aside = aside_of(&fixture.root, "old");

    // What was made ready is gone: it had been put in place, and was taken away since.
    fs::remove_file(aside_of(&fixture.root, "restored")).unwrap();
    fs::write(&aside, "old, and more").unwrap();

    assert_eq!(
        put_back_cut_off(&fixture.root, "f.txt", &stamp, true),
        Err(WriteError::Changed)
    );
    assert!(!fixture.root.join("f.txt").exists());
    assert_eq!(fs::read_to_string(&aside).unwrap(), "old, and more");
}

#[test]
fn two_names_of_the_captured_file_are_one_file_and_it_goes_back_under_one() {
    use std::os::unix::fs::MetadataExt;

    let (fixture, expect, stamp) = cut_off_replace("cut-two");
    let aside = asides(&fixture.root)
        .into_iter()
        .find(|path| fs::read_to_string(path).unwrap() == "old")
        .unwrap();

    // As a stop after a hard link leaves it, where there is no rename that refuses to replace.
    fs::hard_link(&aside, fixture.root.join(".neore-restore-1-2-3")).unwrap();

    assert_eq!(
        put_back_cut_off(&fixture.root, "f.txt", &stamp, true),
        Ok(true)
    );
    assert_eq!(fs::metadata(fixture.root.join("f.txt")).unwrap().nlink(), 1);
    assert_eq!(
        write_file(&fixture.root, "f.txt", b"restored", false, &expect),
        Ok(())
    );
}

#[test]
fn a_file_taken_away_once_the_new_one_was_in_place_does_not_come_back() {
    let fixture = fixture("cut-placed");
    let target = fixture.root.join("f.txt");

    fs::write(&target, "old").unwrap();

    let stamp = stat(&fixture.root, "f.txt").unwrap().unwrap();
    let expect = Expect::Is(stamp.clone());

    stopped_at("after_link", || {
        let _ = write_file(&fixture.root, "f.txt", b"restored", false, &expect);
    });
    assert_eq!(fs::read_to_string(&target).unwrap(), "restored");
    fs::remove_file(&target).unwrap();

    assert_eq!(
        put_back_cut_off(&fixture.root, "f.txt", &stamp, true),
        Err(WriteError::Changed)
    );
    assert!(!target.exists());
    assert_eq!(asides(&fixture.root).len(), 1);
}

#[test]
fn the_number_of_the_device_can_be_another_one_since() {
    let (fixture, _, stamp) = cut_off_replace("cut-device");
    let captured = Stamp {
        dev: "1".to_owned(),
        ..stamp.clone()
    };

    assert_eq!(
        put_back_cut_off(&fixture.root, "f.txt", &captured, true),
        Ok(true)
    );
    assert_eq!(stat(&fixture.root, "f.txt").unwrap(), Some(stamp));
}

#[test]
fn a_folder_in_a_captured_files_place_is_a_change() {
    let fixture = fixture("folder-in-place");

    fs::write(fixture.root.join("f.txt"), "old").unwrap();

    let expect = Expect::Is(stat(&fixture.root, "f.txt").unwrap().unwrap());

    fs::remove_file(fixture.root.join("f.txt")).unwrap();
    fs::create_dir(fixture.root.join("f.txt")).unwrap();

    for expect in [&expect, &Expect::Absent] {
        assert_eq!(
            remove(&fixture.root, "f.txt", expect),
            Err(WriteError::Changed)
        );
        assert_eq!(
            write_file(&fixture.root, "f.txt", b"restored", false, expect),
            Err(WriteError::Changed)
        );
    }

    assert!(fixture.root.join("f.txt").is_dir());
}

#[test]
fn a_folder_that_may_not_be_changed_is_denied_and_its_file_is_untouched() {
    let fixture = fixture("denied");
    let folder = fixture.root.join("sub");

    fs::create_dir(&folder).unwrap();
    fs::write(folder.join("f.txt"), "old").unwrap();

    let expect = Expect::Is(stat(&fixture.root, "sub/f.txt").unwrap().unwrap());

    fs::set_permissions(&folder, fs::Permissions::from_mode(0o555)).unwrap();

    // The super-user may write anywhere: nothing to see then.
    let is_free = fs::write(folder.join("probe"), "").is_ok();
    let results = [
        write_file(&fixture.root, "sub/f.txt", b"restored", false, &expect),
        write_link(&fixture.root, "sub/f.txt", "somewhere", &expect),
        remove(&fixture.root, "sub/f.txt", &expect),
    ];

    fs::set_permissions(&folder, fs::Permissions::from_mode(0o755)).unwrap();

    if !is_free {
        assert_eq!(results, [Err(WriteError::Denied); 3]);
        assert_eq!(fs::read_to_string(folder.join("f.txt")).unwrap(), "old");
        no_temp_left(&folder);
    }
}

/// Runs `work` with the folder closed to changes from the moment the old file is aside until it could not go back: a fault that passes at
/// once, so that what the writer deletes after it is really deleted. `None` for the super-user, whom no bits stop.
fn with_the_folder_closed_after_aside<T>(folder: &Path, work: impl FnOnce() -> T) -> Option<T> {
    let set = |mode: u32| {
        let folder = folder.to_path_buf();

        move || fs::set_permissions(&folder, fs::Permissions::from_mode(mode)).unwrap()
    };

    set(0o555)();

    let is_free = fs::write(folder.join("probe"), "").is_ok();

    set(0o755)();

    if is_free {
        return None;
    }

    super::unix::HOOKS.with(|hooks| {
        let mut hooks = hooks.borrow_mut();

        hooks.insert("after_aside", Box::new(set(0o555)));
        hooks.insert("stranded", Box::new(set(0o755)));
    });

    let result = work();

    super::unix::HOOKS.with(|hooks| hooks.borrow_mut().clear());
    set(0o755)();

    Some(result)
}

#[test]
fn a_file_that_could_not_go_back_is_told_and_goes_back_later() {
    let fixture = fixture("stranded");
    let target = fixture.root.join("f.txt");
    let write = |expect: &Expect| write_file(&fixture.root, "f.txt", b"restored", false, expect);
    let link = |expect: &Expect| write_link(&fixture.root, "f.txt", "somewhere", expect);
    let delete = |expect: &Expect| remove(&fixture.root, "f.txt", expect);

    for (work, is_replaced) in [
        (&write as &dyn Fn(&Expect) -> _, true),
        (&link, true),
        (&delete, false),
    ] {
        fs::write(&target, "old").unwrap();

        let stamp = stat(&fixture.root, "f.txt").unwrap().unwrap();
        let expect = Expect::Is(stamp.clone());
        let Some(result) = with_the_folder_closed_after_aside(&fixture.root, || work(&expect))
        else {
            return;
        };

        assert_eq!(result, Err(WriteError::Aside));
        assert_eq!(WriteError::Aside.phrase(), "io");
        assert!(!target.exists());
        assert_eq!(
            put_back_cut_off(&fixture.root, "f.txt", &stamp, is_replaced),
            Ok(true)
        );
        assert_eq!(fs::read_to_string(&target).unwrap(), "old");

        for left in asides(&fixture.root) {
            fs::remove_file(left).unwrap();
        }
    }
}

#[test]
fn a_replace_that_an_earlier_version_was_stopped_in_is_known() {
    let fixture = fixture("cut-earlier");

    fs::write(fixture.root.join("f.txt"), "old").unwrap();

    let stamp = stat(&fixture.root, "f.txt").unwrap().unwrap();

    // It took a new time for each name; the counts follow one another.
    fs::write(fixture.root.join(".neore-restore-7-4-111"), "restored").unwrap();
    fs::rename(
        fixture.root.join("f.txt"),
        fixture.root.join(".neore-restore-7-5-222"),
    )
    .unwrap();

    assert_eq!(
        put_back_cut_off(&fixture.root, "f.txt", &stamp, true),
        Ok(true)
    );
}

#[test]
fn what_another_write_made_ready_is_no_proof() {
    let (fixture, _, _) = cut_off_replace("cut-pair");
    let target = fixture.root.join("g.txt");

    fs::write(&target, "old").unwrap();

    let stamp = stat(&fixture.root, "g.txt").unwrap().unwrap();
    let expect = Expect::Is(stamp.clone());

    // The leftovers of `f.txt` are beside it, of this very process.
    stopped_at("after_link", || {
        let _ = write_file(&fixture.root, "g.txt", b"restored", false, &expect);
    });
    fs::remove_file(&target).unwrap();

    assert_eq!(
        put_back_cut_off(&fixture.root, "g.txt", &stamp, true),
        Err(WriteError::Changed)
    );
    assert!(!target.exists());
}

#[test]
fn only_a_restore_syncs_its_folders() {
    let fixture = fixture("syncs");
    let count = std::rc::Rc::new(std::cell::Cell::new(0));
    let counted = std::rc::Rc::clone(&count);

    super::unix::HOOKS.with(|hooks| {
        hooks.borrow_mut().insert(
            "sync_names",
            Box::new(move || counted.set(counted.get() + 1)),
        );
    });
    fs::write(fixture.root.join("moved.txt"), "copied").unwrap();
    remove(&fixture.root, "moved.txt", &Expect::Any).unwrap();
    assert_eq!(count.get(), 0);

    write_file(&fixture.root, "f.txt", b"new", false, &Expect::Absent).unwrap();
    assert_eq!(count.get(), 1);

    let expect = Expect::Is(stat(&fixture.root, "f.txt").unwrap().unwrap());

    remove(&fixture.root, "f.txt", &expect).unwrap();
    super::unix::HOOKS.with(|hooks| hooks.borrow_mut().clear());
    assert_eq!(count.get(), 2);
}

#[test]
fn a_folder_that_may_be_written_but_not_listed_takes_a_restore() {
    let fixture = fixture("unlisted");
    let folder = fixture.root.join("sub");

    fs::create_dir(&folder).unwrap();
    fs::write(folder.join("f.txt"), "old").unwrap();

    let expect = Expect::Is(stat(&fixture.root, "sub/f.txt").unwrap().unwrap());

    fs::set_permissions(&folder, fs::Permissions::from_mode(0o311)).unwrap();

    let result = write_file(&fixture.root, "sub/f.txt", b"restored", false, &expect);

    fs::set_permissions(&folder, fs::Permissions::from_mode(0o755)).unwrap();
    assert_eq!(result, Ok(()));
    assert_eq!(
        fs::read_to_string(folder.join("f.txt")).unwrap(),
        "restored"
    );
}

#[test]
fn a_new_folder_in_one_that_may_not_be_written_is_denied() {
    let fixture = fixture("denied-folder");
    let folder = fixture.root.join("sub");

    fs::create_dir(&folder).unwrap();
    fs::set_permissions(&folder, fs::Permissions::from_mode(0o555)).unwrap();

    let is_free = fs::write(folder.join("probe"), "").is_ok();
    let result = write_file(&fixture.root, "sub/new/f.txt", b"x", false, &Expect::Absent);

    fs::set_permissions(&folder, fs::Permissions::from_mode(0o755)).unwrap();

    if !is_free {
        assert_eq!(result, Err(WriteError::Denied));
    }
}

#[test]
fn an_error_that_can_pass_is_not_taken_for_an_answer_about_the_path() {
    let of = std::io::Error::from_raw_os_error;

    for code in [libc::ELOOP, libc::ENOTDIR, libc::EACCES] {
        assert_eq!(super::unix::way_fault(&of(code)), WriteError::Outside);
    }

    for code in [libc::EMFILE, libc::ENFILE, libc::EIO, libc::ETIMEDOUT] {
        assert_eq!(super::unix::way_fault(&of(code)), WriteError::Io);
    }

    for code in [libc::EIO, libc::ENOSPC, libc::EDQUOT] {
        assert!(super::unix::is_lost(&of(code)));
    }

    // A file system that cannot sync a folder must not stop every restore in it.
    for code in [libc::EINVAL, libc::ENOTSUP, libc::EBADF] {
        assert!(!super::unix::is_lost(&of(code)));
    }
}

/// `cargo test --lib -- --ignored --nocapture what_a_restore_of_1000_files_costs`
#[test]
#[ignore = "a measurement, not a check"]
fn what_a_restore_of_1000_files_costs() {
    let fixture = fixture("cost");

    for index in 0..1000 {
        let folder = fixture.root.join(format!("d{}", index % 50));

        fs::create_dir_all(&folder).unwrap();
        fs::write(folder.join(format!("f{index}.txt")), "old").unwrap();
    }

    let start = std::time::Instant::now();

    for index in 0..1000 {
        let rel = format!("d{}/f{index}.txt", index % 50);
        let expect = Expect::Is(stat(&fixture.root, &rel).unwrap().unwrap());

        write_file(&fixture.root, &rel, b"restored", false, &expect).unwrap();
    }

    println!("1,000 files: {:?}", start.elapsed());
}

#[test]
fn nothing_is_put_back_through_a_link_or_outside_the_folder() {
    let fixture = fixture("cut-link");
    let kept = fixture.outside.join(".neore-restore-1-2-3");

    fs::rename(fixture.outside.join("keep.txt"), &kept).unwrap();
    symlink(&fixture.outside, fixture.root.join("sub")).unwrap();

    let stamp = stat(&fixture.outside, ".neore-restore-1-2-3")
        .unwrap()
        .unwrap();

    assert_eq!(
        put_back_cut_off(&fixture.root, "sub/f.txt", &stamp, true),
        Err(WriteError::Outside)
    );
    assert_eq!(
        put_back_cut_off(&fixture.root, "../outside/f.txt", &stamp, true),
        Err(WriteError::Path)
    );
    assert_eq!(
        put_back_cut_off(&fixture.root, ".env", &stamp, true),
        Err(WriteError::Secret)
    );
    assert!(kept.exists());
    assert_eq!(fs::read_dir(&fixture.outside).unwrap().count(), 1);
    // A folder that is not there any more has nothing beside the name.
    assert_eq!(
        put_back_cut_off(&fixture.root, "gone/f.txt", &stamp, true),
        Ok(false)
    );
}

#[test]
fn a_file_edited_since_it_was_captured_never_goes_aside() {
    let fixture = fixture("cut-edited");
    let target = fixture.root.join("f.txt");

    fs::write(&target, "old").unwrap();

    let expect = Expect::Is(stat(&fixture.root, "f.txt").unwrap().unwrap());

    fs::write(&target, "edited by the person since").unwrap();

    // Nothing would tell the edited file to be the captured one if the app stopped once it was aside.
    super::unix::HOOKS.with(|hooks| {
        hooks
            .borrow_mut()
            .insert("after_aside", Box::new(|| panic!("it went aside")));
    });

    assert_eq!(
        write_file(&fixture.root, "f.txt", b"restored", false, &expect),
        Err(WriteError::Changed)
    );
    assert_eq!(
        write_link(&fixture.root, "f.txt", "somewhere", &expect),
        Err(WriteError::Changed)
    );
    assert_eq!(
        remove(&fixture.root, "f.txt", &expect),
        Err(WriteError::Changed)
    );
    super::unix::HOOKS.with(|hooks| hooks.borrow_mut().clear());

    assert_eq!(
        fs::read_to_string(&target).unwrap(),
        "edited by the person since"
    );
    no_temp_left(&fixture.root);
}

#[test]
fn a_save_that_lands_between_the_look_and_the_move_goes_back_under_its_name() {
    let fixture = fixture("race-aside");
    let target = fixture.root.join("f.txt");
    let replace = |expect: &Expect| write_file(&fixture.root, "f.txt", b"restored", false, expect);
    let delete = |expect: &Expect| remove(&fixture.root, "f.txt", expect);

    for work in [&replace as &dyn Fn(&Expect) -> _, &delete] {
        fs::write(&target, "old").unwrap();

        let expect = Expect::Is(stat(&fixture.root, "f.txt").unwrap().unwrap());
        let result = with_save_at(
            "before_aside",
            target.clone(),
            "saved by the person",
            || work(&expect),
        );

        assert_eq!(result, Err(WriteError::Changed));
        assert_eq!(fs::read_to_string(&target).unwrap(), "saved by the person");
        no_temp_left(&fixture.root);
    }
}

#[test]
fn a_file_is_never_left_under_two_names() {
    use std::os::unix::fs::MetadataExt;

    let fixture = fixture("cut-link-step");
    let target = fixture.root.join("f.txt");

    // Where the file system has no rename that refuses to replace, a hard link is made instead, and a stop right after it leaves two names.
    if !super::unix::has_rename_new(&fixture.root) {
        return;
    }

    // Such a file reads as hard-linked, which a capture skips and an undo cannot tell to be the restored one.
    for expect in ["absent", "is"] {
        let expect = match expect {
            "absent" => Expect::Absent,
            _ => Expect::Is(stat(&fixture.root, "f.txt").unwrap().unwrap()),
        };

        stopped_at("after_link", || {
            let _ = write_file(&fixture.root, "f.txt", b"restored", false, &expect);
        });
        assert_eq!(fs::read_to_string(&target).unwrap(), "restored");
        assert_eq!(fs::metadata(&target).unwrap().nlink(), 1);
    }
}
