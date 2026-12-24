//! The command walk of the notes: the files of the session's folder before and after a command, and what differs.
//!
//! The listing goes through the confined folder reads of [`crate::fs`] (a folder swapped for a link in the middle fails
//! the walk) and no link is followed. A file is the same when its size is and its bytes' hash is (files up to
//! [`HASH_FILE_MAX`]); a larger one, or one that cannot be read, by its modification time, which a coarse volume may not
//! move for a quick rewrite (so a file with no hash is the one place a change can go unseen). A bound passed gives no
//! snapshot: nothing is claimed.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use super::{raw_fingerprint, relative};
use crate::agent::secrets::looks_secret;
use crate::folder_view::SKIPPED_FOLDERS;
use crate::fs;
use crate::protect::name_key;

/// The largest file whose bytes are hashed.
const HASH_FILE_MAX: u64 = 64 * 1024;

/// What a walk may do before it gives up: entries seen, bytes hashed in all, and time taken.
struct Bounds {
    entries: usize,
    hashed: u64,
    time: Duration,
}

const BOUNDS: Bounds = Bounds {
    entries: 20_000,
    hashed: 8 * 1024 * 1024,
    time: Duration::from_secs(3),
};

#[derive(Debug)]
struct Entry {
    shown: String,
    len: u64,
    mtime: Option<u128>,
    hash: Option<Vec<u8>>,
    /// A name that usually holds a secret: compared by size and time, never opened, never named.
    secret: bool,
}

impl Entry {
    fn same(&self, other: &Entry) -> bool {
        self.len == other.len
            && match (&self.hash, &other.hash) {
                (Some(a), Some(b)) => a == b,
                _ => self.mtime == other.mtime,
            }
    }
}

/// The files of the session's folder at one moment, and the folders that were not entered.
#[derive(Debug, Default)]
pub(in crate::agent::toolkit) struct Snapshot {
    files: BTreeMap<String, Entry>,
    skipped: BTreeSet<String>,
}

/// Walks `cwd` (into no link, no skipped folder and not `scratch`). `None` when a bound was passed or the turn was
/// cancelled, checked at every entry.
pub(in crate::agent::toolkit) fn snapshot(
    cwd: &Path,
    roots: &[PathBuf],
    scratch: &Path,
    cancel: &AtomicBool,
) -> Option<Snapshot> {
    snapshot_within(cwd, roots, scratch, cancel, &BOUNDS)
}

fn snapshot_within(
    cwd: &Path,
    roots: &[PathBuf],
    scratch: &Path,
    cancel: &AtomicBool,
    bounds: &Bounds,
) -> Option<Snapshot> {
    let started = Instant::now();
    let (mut seen, mut hashed) = (0usize, 0u64);
    let mut found = Snapshot::default();
    let mut stack = vec![cwd.to_path_buf()];

    while let Some(dir) = stack.pop() {
        let Ok((entries, more)) = fs::dir_entries(roots, &dir, bounds.entries - seen) else {
            continue;
        };

        if more {
            return None;
        }

        for (name, kind, len) in entries {
            seen += 1;

            if cancel.load(Ordering::SeqCst) || started.elapsed() >= bounds.time {
                return None;
            }

            let path = dir.join(&name);

            if kind == "dir" {
                if let Some(skipped) = SKIPPED_FOLDERS.iter().find(|skipped| **skipped == name) {
                    found.skipped.insert((*skipped).to_owned());
                } else if !path.starts_with(scratch) {
                    stack.push(path);
                }

                continue;
            }

            let Some(shown) = relative(cwd, &path) else {
                continue;
            };
            let secret = looks_secret(&path);
            let mut hash = None;

            if !secret && kind == "file" && len <= HASH_FILE_MAX {
                hashed += len;

                if hashed > bounds.hashed {
                    return None;
                }

                hash = raw_fingerprint(roots, &path, HASH_FILE_MAX).map(|(hash, _)| hash);
            }

            let mtime = hash.is_none().then(|| mtime_of(&path)).flatten();

            found.files.insert(
                name_key(Path::new(&shown)),
                Entry {
                    shown,
                    len,
                    mtime,
                    hash,
                    secret,
                },
            );
        }
    }

    Some(found)
}

fn mtime_of(path: &Path) -> Option<u128> {
    std::fs::symlink_metadata(path)
        .ok()?
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
        .map(|since| since.as_nanos())
}

/// What differs between two walks, by name and sorted. A secret-named file only sets `hidden`.
#[derive(Debug, Default, PartialEq, Eq)]
pub(in crate::agent::toolkit) struct Changes {
    pub created: Vec<String>,
    pub changed: Vec<String>,
    pub deleted: Vec<String>,
    pub hidden: bool,
    /// The folders neither walk entered, named only where they exist.
    pub skipped: BTreeSet<String>,
}

impl Changes {
    pub fn is_empty(&self) -> bool {
        self.created.is_empty()
            && self.changed.is_empty()
            && self.deleted.is_empty()
            && !self.hidden
    }
}

/// What differs between the walks before and after a command, the second walk made only if the first gave a snapshot.
pub(in crate::agent::toolkit) fn changes_between(
    before: Option<Snapshot>,
    after: impl FnOnce() -> Option<Snapshot>,
) -> Option<Changes> {
    let before = before?;

    after().map(|after| changes(&before, &after))
}

fn changes(before: &Snapshot, after: &Snapshot) -> Changes {
    let mut out = Changes {
        skipped: before.skipped.union(&after.skipped).cloned().collect(),
        ..Changes::default()
    };
    let put = |entry: &Entry, list: fn(&mut Changes) -> &mut Vec<String>, out: &mut Changes| {
        if entry.secret {
            out.hidden = true;
        } else {
            list(out).push(entry.shown.clone());
        }
    };

    for (key, now) in &after.files {
        match before.files.get(key) {
            None => put(now, |c| &mut c.created, &mut out),
            Some(was) if !was.same(now) => put(now, |c| &mut c.changed, &mut out),
            Some(_) => {}
        }
    }

    for (key, was) in &before.files {
        if !after.files.contains_key(key) {
            put(was, |c| &mut c.deleted, &mut out);
        }
    }

    for list in [&mut out.created, &mut out.changed, &mut out.deleted] {
        list.sort();
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(shown: &str, len: u64, hash: Option<&str>, mtime: u128, secret: bool) -> Entry {
        Entry {
            shown: shown.into(),
            len,
            mtime: Some(mtime),
            hash: hash.map(crate::agent::toolkit::digest),
            secret,
        }
    }

    fn snap(entries: Vec<Entry>) -> Snapshot {
        let mut snapshot = Snapshot::default();

        for item in entries {
            snapshot
                .files
                .insert(name_key(Path::new(&item.shown)), item);
        }

        snapshot
    }

    #[test]
    fn what_a_command_changed_is_sorted_and_a_secret_file_is_only_counted() {
        let before = snap(vec![
            entry("a.txt", 1, Some("a"), 1, false),
            entry("gone.txt", 1, None, 1, false),
            entry(".env", 5, None, 1, true),
            entry("same.txt", 3, Some("same"), 1, false),
        ]);
        let after = snap(vec![
            entry("a.txt", 2, Some("aa"), 2, false),
            entry("new.txt", 1, None, 2, false),
            entry(".env", 6, None, 2, true),
            // The same text with a new time is not a change.
            entry("same.txt", 3, Some("same"), 9, false),
            entry("b.txt", 1, None, 2, false),
        ]);
        let diff = changes(&before, &after);

        assert_eq!(diff.created, ["b.txt", "new.txt"]);
        assert_eq!(diff.changed, ["a.txt"]);
        assert_eq!(diff.deleted, ["gone.txt"]);
        assert!(diff.hidden);
    }

    #[test]
    fn a_file_with_no_hash_is_the_same_only_if_its_time_is() {
        let before = snap(vec![entry("big.bin", 9, None, 1, false)]);

        assert!(changes(&before, &snap(vec![entry("big.bin", 9, None, 1, false)])).is_empty());
        assert_eq!(
            changes(&before, &snap(vec![entry("big.bin", 9, None, 2, false)])).changed,
            ["big.bin"]
        );
        // The size alone decides when it differs.
        assert_eq!(
            changes(&before, &snap(vec![entry("big.bin", 10, None, 1, false)])).changed,
            ["big.bin"]
        );
    }

    #[test]
    fn the_folders_not_entered_are_named_from_both_walks() {
        let (mut before, mut after) = (Snapshot::default(), Snapshot::default());

        before.skipped.insert(".git".into());
        after.skipped.insert("node_modules".into());

        assert_eq!(
            changes(&before, &after).skipped,
            [".git".to_owned(), "node_modules".to_owned()]
                .into_iter()
                .collect()
        );
    }

    fn folder(name: &str) -> crate::test_dir::TestDir {
        crate::test_dir::TestDir::new(name).canonical()
    }

    #[test]
    fn a_folder_is_listed_through_the_confined_read_and_only_inside_the_roots() {
        let (dir, elsewhere) = (folder("walk-roots"), folder("walk-elsewhere"));

        std::fs::write(dir.join("a.txt"), "a").unwrap();
        std::fs::create_dir(dir.join("sub")).unwrap();
        std::fs::write(dir.join("sub").join("b.txt"), "b").unwrap();

        let no_cancel = AtomicBool::new(false);
        let files = |roots: &[PathBuf]| {
            snapshot(&dir, roots, &elsewhere, &no_cancel)
                .unwrap()
                .files
                .into_values()
                .map(|entry| entry.shown)
                .collect::<Vec<_>>()
        };

        assert_eq!(
            files(&[dir.to_path_buf()]),
            ["a.txt", "sub/b.txt"]
                .map(String::from)
                .to_vec()
                .tap_sorted()
        );
        // A folder that is not inside a root is not read at all (a plain `read_dir` would list it).
        assert!(files(&[elsewhere.to_path_buf()]).is_empty());
    }

    trait Sorted {
        fn tap_sorted(self) -> Self;
    }

    impl Sorted for Vec<String> {
        fn tap_sorted(mut self) -> Self {
            self.sort();

            self
        }
    }

    #[test]
    fn the_time_is_checked_at_every_entry_and_a_cancel_gives_no_snapshot() {
        let dir = folder("walk-bounds");

        for n in 0..5 {
            std::fs::write(dir.join(format!("{n}.txt")), "x").unwrap();
        }

        let roots = [dir.to_path_buf()];
        let (quiet, cancelled) = (AtomicBool::new(false), AtomicBool::new(true));
        let bounds = |entries, time| Bounds {
            entries,
            hashed: u64::MAX,
            time,
        };

        // One folder is all there is: a check made once per folder would pass it.
        assert!(
            snapshot_within(&dir, &roots, &dir, &quiet, &bounds(100, Duration::ZERO)).is_none()
        );
        assert!(snapshot_within(
            &dir,
            &roots,
            &dir,
            &quiet,
            &bounds(4, Duration::from_secs(60))
        )
        .is_none());
        assert!(snapshot_within(
            &dir,
            &roots,
            &dir,
            &cancelled,
            &bounds(100, Duration::from_secs(60))
        )
        .is_none());
        assert_eq!(
            snapshot_within(
                &dir,
                &roots,
                &dir,
                &quiet,
                &bounds(100, Duration::from_secs(60))
            )
            .unwrap()
            .files
            .len(),
            5
        );
    }

    #[test]
    fn the_second_walk_is_made_only_when_the_first_gave_a_snapshot() {
        let mut walked = false;

        assert!(changes_between(None, || {
            walked = true;

            Some(Snapshot::default())
        })
        .is_none());
        assert!(!walked);
        assert!(changes_between(Some(Snapshot::default()), || None).is_none());
        assert!(
            changes_between(Some(Snapshot::default()), || Some(Snapshot::default()))
                .is_some_and(|found| found.is_empty())
        );
    }
}
