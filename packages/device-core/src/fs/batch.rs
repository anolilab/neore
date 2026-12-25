//! Several files written all or none: [`write_all`] checks every target first and writes them one by one, and when a
//! write fails it puts back what the earlier ones changed. The caller has already judged each path
//! ([`super::resolve_for_write`], [`super::refuse_protected`]); this is the one writer that applies them together.
//!
//! Every open here, the checks and the undo included, goes through the confined walk of this module's parent (no
//! component below a root is followed as a link): a folder swapped for a link since the paths were resolved fails the
//! open, and the undo never touches a name outside the roots.
//!
//! A file that is not what the change was made from any more is not touched, by the write or by the undo: the batch fails and
//! says so. Each write is whole or not at all ([`super::replace`]).
//!
//! What it does not cover: a process killed in the middle of the writes leaves the files written so far (there is no
//! journal).

use std::io;
use std::path::PathBuf;

use super::{
    file_has_other_names, open_probe, read_text, refuse_protected, remove_created, replace,
    write_with, Contents, Expected, Fingerprint, WriteRules, MAX_FILE_BYTES,
};

/// One file's change: the text it holds now (`None`: it does not exist and is created) and the text it will hold.
#[derive(Clone, Debug)]
pub struct Change {
    pub after: String,
    pub before: Option<String>,
    pub path: PathBuf,
}

/// Why one write failed. What is there after the first two is someone else's: a created name that was taken since the check,
/// or a file that changed since it was read. The undo leaves both alone.
#[derive(Debug)]
enum Failure {
    Changed(String),
    /// Changed, and what was saved could not go back under the file's name.
    Kept(String),
    NameTaken,
    Other(String),
}

impl Failure {
    fn text(&self) -> String {
        match self {
            Failure::NameTaken => "the name was taken since the check".to_owned(),
            Failure::Changed(text) | Failure::Kept(text) | Failure::Other(text) => text.clone(),
        }
    }
}

/// What is checked for one file before any is written, so that a refusal changes nothing: its size, the protected paths,
/// that a new name is free and that an existing file opens for writing (a file another program holds is a sharing
/// violation on Windows) and has one name when the rules say so. The planner calls it too, so a patch that could not be
/// written is never shown to the person.
pub fn check(roots: &[PathBuf], change: &Change, rules: &WriteRules) -> Result<(), String> {
    let path = &change.path;

    if change.after.len() as u64 > MAX_FILE_BYTES {
        return Err(format!("{}: content is larger than 1 MiB", path.display()));
    }

    refuse_protected(path, rules)?;

    match &change.before {
        None => {
            if std::fs::symlink_metadata(path).is_ok() {
                return Err(format!("{}: the file exists", path.display()));
            }
        }
        Some(_) => {
            let file = open_probe(roots, path)
                .map_err(|error| format!("{}: cannot be written ({error})", path.display()))?;

            // Read from that handle, on Unix and on Windows alike; a count that cannot be read is a refusal.
            if rules.refuse_hard_links && file_has_other_names(&file).unwrap_or(true) {
                return Err(format!(
                    "{}: the file has more than one name (a hard link) and is not changed",
                    path.display()
                ));
            }
        }
    }

    Ok(())
}

/// Writes every change, or none: see the module's text. The error names the file that failed, and whether the earlier
/// ones were put back.
pub fn write_all(roots: &[PathBuf], changes: &[Change], rules: &WriteRules) -> Result<(), String> {
    for change in changes {
        check(roots, change, rules)?;
    }

    write_each(roots, changes, rules, |_, change| {
        write_one(roots, change, rules)
    })
}

fn write_one(roots: &[PathBuf], change: &Change, rules: &WriteRules) -> Result<(), Failure> {
    let after = change.after.as_bytes();
    let written = match &change.before {
        None => replace::create(roots, &change.path, after),
        Some(before) => replace::replace(
            roots,
            &change.path,
            after,
            rules,
            &Expected::Holds(Fingerprint::of(before.as_bytes())),
        ),
    };

    written.map_err(|error| match error.kind() {
        io::ErrorKind::AlreadyExists => Failure::NameTaken,
        _ if replace::is_kept(&error) => Failure::Kept(error.to_string()),
        _ if replace::is_changed(&error) => Failure::Changed(error.to_string()),
        _ => Failure::Other(error.to_string()),
    })
}

/// The writes of [`write_all`], each by `write` (which gets the number of the change), and the undo when one fails. A
/// test passes a writer that fails, or that changes the folder in between, as a full disk or a racing process would.
fn write_each(
    roots: &[PathBuf],
    changes: &[Change],
    rules: &WriteRules,
    mut write: impl FnMut(usize, &Change) -> Result<(), Failure>,
) -> Result<(), String> {
    for (index, change) in changes.iter().enumerate() {
        if let Err(failure) = write(index, change) {
            let problems = undo(roots, &changes[..=index], rules, &failure);
            let state = if problems.is_empty() {
                "nothing was changed".to_owned()
            } else {
                format!(
                    "these files could not be put back and may hold the patch's text or none of it: {}",
                    problems.join("; ")
                )
            };

            return Err(format!(
                "{}: {}; {state}",
                change.path.display(),
                failure.text()
            ));
        }
    }

    Ok(())
}

/// Puts back the files of `done`, newest first, over what this batch wrote and nothing else. The last one failed, and its write
/// put it back itself. What it could not put back is returned.
fn undo(roots: &[PathBuf], done: &[Change], rules: &WriteRules, failure: &Failure) -> Vec<String> {
    let Some((failed, written)) = done.split_last() else {
        return Vec::new();
    };
    let mut problems = Vec::new();
    let mut note = |change: &Change, outcome: Result<(), String>| {
        if let Err(error) = outcome {
            problems.push(format!("{}: {error}", change.path.display()));
        }
    };

    // What is there otherwise is someone else's: a name that was taken, or a file that changed.
    if matches!(failure, Failure::Kept(_) | Failure::Other(_)) {
        let as_before = match &failed.before {
            Some(before) => holds(roots, failed, before),
            None => replace::expectation(roots, &failed.path) == Expected::Missing,
        };

        note(
            failed,
            as_before
                .then_some(())
                .ok_or_else(|| "it is not as it was before the write".to_owned()),
        );
    }

    for change in written.iter().rev() {
        let outcome = match &change.before {
            Some(before) => {
                let ours = Expected::Holds(Fingerprint::of(change.after.as_bytes()));

                write_with(roots, &change.path, before, true, rules, &ours).map(|_| ())
            }
            None => remove_ours(roots, change),
        };

        note(change, outcome);
    }

    problems
}

/// Removes a file this batch made, unless someone wrote to it since.
fn remove_ours(roots: &[PathBuf], change: &Change) -> Result<(), String> {
    match replace::expectation(roots, &change.path) {
        Expected::Missing => return Ok(()),
        Expected::Holds(now) if now == Fingerprint::of(change.after.as_bytes()) => {}
        _ => return Err("it is not what the patch made any more, so it was left there".into()),
    }

    match remove_created(roots, &change.path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        other => other.map_err(|error| error.to_string()),
    }
}

/// Whether the file still holds exactly `before`.
fn holds(roots: &[PathBuf], change: &Change, before: &str) -> bool {
    matches!(read_text(roots, &change.path), Ok(Contents::Text { text, .. }) if text == before)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_dir::TestDir;

    fn setup(name: &str) -> (TestDir, Vec<PathBuf>) {
        let dir = TestDir::new(name).canonical();
        let roots = vec![dir.to_path_buf()];

        (dir, roots)
    }

    fn change(path: PathBuf, before: Option<&str>, after: &str) -> Change {
        Change {
            after: after.into(),
            before: before.map(str::to_owned),
            path,
        }
    }

    /// The real writer, except that write number `fail_at` fails as a full disk would.
    fn failing_at(
        roots: &[PathBuf],
        rules: &WriteRules,
        fail_at: usize,
    ) -> impl FnMut(usize, &Change) -> Result<(), Failure> {
        let (roots, rules) = (roots.to_vec(), rules.clone());

        move |index, change| {
            if index == fail_at {
                Err(Failure::Other(
                    "the disk refused the write (injected)".into(),
                ))
            } else {
                write_one(&roots, change, &rules)
            }
        }
    }

    #[test]
    fn every_change_is_written() {
        let (dir, roots) = setup("batch-all");

        std::fs::write(dir.join("a.txt"), "one\r\n").unwrap();

        let changes = [
            change(dir.join("a.txt"), Some("one\r\n"), "two\r\n"),
            change(dir.join("b.txt"), None, "new"),
        ];

        write_all(&roots, &changes, &WriteRules::default()).unwrap();

        assert_eq!(std::fs::read(dir.join("a.txt")).unwrap(), b"two\r\n");
        assert_eq!(std::fs::read_to_string(dir.join("b.txt")).unwrap(), "new");
    }

    #[test]
    fn a_write_that_fails_puts_back_the_earlier_files_and_removes_the_new_ones() {
        let (dir, roots) = setup("batch-rollback");
        let rules = WriteRules::default();

        std::fs::write(dir.join("a.txt"), "A").unwrap();
        std::fs::write(dir.join("c.txt"), "C").unwrap();

        for failing in 0..3 {
            let changes = [
                change(dir.join("a.txt"), Some("A"), "A2"),
                change(dir.join("new.txt"), None, "N"),
                change(dir.join("c.txt"), Some("C"), "C2"),
            ];
            let error = write_each(
                &roots,
                &changes,
                &rules,
                failing_at(&roots, &rules, failing),
            )
            .unwrap_err();

            assert!(error.contains("nothing was changed"), "{error}");
            assert_eq!(std::fs::read_to_string(dir.join("a.txt")).unwrap(), "A");
            assert_eq!(std::fs::read_to_string(dir.join("c.txt")).unwrap(), "C");
            assert!(!dir.join("new.txt").exists(), "failing at {failing}");
        }
    }

    #[test]
    fn a_name_taken_after_the_check_is_not_removed_by_the_undo() {
        let (dir, roots) = setup("batch-taken");
        let rules = WriteRules::default();

        std::fs::write(dir.join("a.txt"), "A").unwrap();

        let changes = [
            change(dir.join("a.txt"), Some("A"), "A2"),
            change(dir.join("late.txt"), None, "mine"),
        ];
        let write_for_real = {
            let (roots, rules) = (roots.clone(), rules.clone());

            move |change: &Change| write_one(&roots, change, &rules)
        };
        let error = write_each(&roots, &changes, &rules, |index, change| {
            if index == 1 {
                // Another process makes the name between the check and the write.
                std::fs::write(dir.join("late.txt"), "theirs").unwrap();
            }

            write_for_real(change)
        })
        .unwrap_err();

        assert!(error.contains("taken"), "{error}");
        assert_eq!(std::fs::read_to_string(dir.join("a.txt")).unwrap(), "A");
        assert_eq!(
            std::fs::read_to_string(dir.join("late.txt")).unwrap(),
            "theirs"
        );
    }

    #[test]
    fn a_protected_path_an_existing_name_or_an_oversize_text_refuses_the_whole_batch_before_any_write(
    ) {
        let (dir, roots) = setup("batch-refuse");
        let rules = WriteRules {
            protect: Some(crate::protect::Protect {
                files: vec![dir.join("guarded.txt")],
                roots: roots.clone(),
            }),
            refuse_hard_links: false,
        };

        std::fs::write(dir.join("a.txt"), "A").unwrap();
        std::fs::write(dir.join("guarded.txt"), "G").unwrap();
        std::fs::write(dir.join("taken.txt"), "T").unwrap();

        let a = change(dir.join("a.txt"), Some("A"), "A2");
        let refusals = [
            (
                change(dir.join("guarded.txt"), Some("G"), "G2"),
                "protected",
            ),
            (change(dir.join("taken.txt"), None, "N"), "the file exists"),
            (
                change(
                    dir.join("big.txt"),
                    None,
                    &"x".repeat(MAX_FILE_BYTES as usize + 1),
                ),
                "larger than 1 MiB",
            ),
        ];

        for (bad, why) in refusals {
            let error = write_all(&roots, &[a.clone(), bad], &rules).unwrap_err();

            assert!(error.contains(why), "{error}");
            assert_eq!(std::fs::read_to_string(dir.join("a.txt")).unwrap(), "A");
        }

        assert_eq!(std::fs::read_to_string(dir.join("taken.txt")).unwrap(), "T");
    }

    #[cfg(unix)]
    #[test]
    fn a_hard_linked_file_refuses_the_whole_batch_when_the_rule_is_on() {
        let (dir, roots) = setup("batch-hardlink");
        let rules = WriteRules {
            protect: None,
            refuse_hard_links: true,
        };

        std::fs::write(dir.join("a.txt"), "A").unwrap();
        std::fs::write(dir.join("b.txt"), "B").unwrap();
        std::fs::hard_link(dir.join("b.txt"), dir.join("b-alias.txt")).unwrap();

        let changes = [
            change(dir.join("a.txt"), Some("A"), "A2"),
            change(dir.join("b.txt"), Some("B"), "B2"),
        ];
        let error = write_all(&roots, &changes, &rules).unwrap_err();

        assert!(error.contains("hard link"), "{error}");
        assert_eq!(std::fs::read_to_string(dir.join("a.txt")).unwrap(), "A");
        assert_eq!(std::fs::read_to_string(dir.join("b.txt")).unwrap(), "B");
    }

    /// The probe of the check goes through the confined walk too: a folder inside the root that is a link to somewhere else
    /// is not followed, so a file there is not found writable.
    #[cfg(unix)]
    #[test]
    fn the_check_does_not_follow_a_folder_that_is_a_link() {
        let (dir, roots) = setup("batch-check-link");
        let other = TestDir::new("batch-check-link-outside").canonical();

        std::fs::write(other.join("f.txt"), "x").unwrap();
        std::os::unix::fs::symlink(&*other, dir.join("sub")).unwrap();

        let error = check(
            &roots,
            &change(dir.join("sub").join("f.txt"), Some("x"), "y"),
            &WriteRules::default(),
        )
        .unwrap_err();

        assert!(error.contains("cannot be written"), "{error}");
    }

    /// A folder swapped for a link to another place after the check: the create is refused, and the undo must not remove
    /// the file of that name in the place the link now leads to.
    #[cfg(unix)]
    #[test]
    fn the_undo_never_removes_a_file_outside_the_root_when_a_folder_was_swapped_for_a_link() {
        let (dir, roots) = setup("batch-swap");
        let other = TestDir::new("batch-swap-outside").canonical();
        let rules = WriteRules::default();

        std::fs::create_dir(dir.join("sub")).unwrap();
        std::fs::write(dir.join("a.txt"), "A").unwrap();
        std::fs::write(other.join("new.txt"), "OUTSIDE").unwrap();

        let changes = [
            change(dir.join("a.txt"), Some("A"), "A2"),
            change(dir.join("sub").join("new.txt"), None, "N"),
        ];

        for change in &changes {
            check(&roots, change, &rules).unwrap();
        }

        let error = write_each(&roots, &changes, &rules, |index, change| {
            if index == 1 {
                std::fs::rename(dir.join("sub"), dir.join("sub-real")).unwrap();
                std::os::unix::fs::symlink(&*other, dir.join("sub")).unwrap();
            }

            write_one(&roots, change, &rules)
        })
        .unwrap_err();

        assert_eq!(
            std::fs::read_to_string(other.join("new.txt")).unwrap(),
            "OUTSIDE",
            "{error}"
        );
        assert_eq!(std::fs::read_to_string(dir.join("a.txt")).unwrap(), "A");
        // The report does not claim that nothing was changed when the undo could not be sure.
        assert!(error.contains("could not be put back"), "{error}");
    }

    /// Runs the batch for real, with `save` made by someone else before the change with this number.
    fn with_a_save_before(
        number: usize,
        save: impl Fn(),
        roots: &[PathBuf],
        changes: &[Change],
    ) -> Result<(), String> {
        write_each(roots, changes, &WriteRules::default(), |index, change| {
            if index == number {
                save();
            }

            write_one(roots, change, &WriteRules::default())
        })
    }

    #[test]
    fn a_file_saved_since_the_check_keeps_the_save_and_the_earlier_files_are_put_back() {
        let (dir, roots) = setup("saved-since");
        let (a, b) = (dir.join("a.txt"), dir.join("b.txt"));

        std::fs::write(&a, "a").unwrap();
        std::fs::write(&b, "b").unwrap();

        let error = with_a_save_before(
            1,
            || std::fs::write(&b, "saved by the person").unwrap(),
            &roots,
            &[
                change(a.clone(), Some("a"), "A"),
                change(b.clone(), Some("b"), "B"),
            ],
        )
        .unwrap_err();

        assert!(error.contains(super::super::CHANGED), "{error}");
        assert_eq!(std::fs::read_to_string(&a).unwrap(), "a");
        assert_eq!(std::fs::read_to_string(&b).unwrap(), "saved by the person");
    }

    #[test]
    fn the_undo_leaves_a_file_that_was_saved_after_the_batch_wrote_it() {
        let (dir, roots) = setup("saved-after");
        let (a, b) = (dir.join("a.txt"), dir.join("b.txt"));

        std::fs::write(&a, "a").unwrap();
        std::fs::write(&b, "b").unwrap();

        let error = with_a_save_before(
            1,
            || {
                std::fs::write(&a, "saved by the person").unwrap();
                std::fs::write(&b, "changed").unwrap();
            },
            &roots,
            &[
                change(a.clone(), Some("a"), "A"),
                change(b.clone(), Some("b"), "B"),
            ],
        )
        .unwrap_err();

        assert!(error.contains("could not be put back"), "{error}");
        assert_eq!(std::fs::read_to_string(&a).unwrap(), "saved by the person");
    }
}
