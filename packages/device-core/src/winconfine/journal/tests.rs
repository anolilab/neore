//! The journal against a fake descriptor store and a real journal file.

use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::panic::{catch_unwind, AssertUnwindSafe};

use super::super::tree::fake::Memory;
use super::super::tree::Facts;
use super::*;
use crate::test_dir::TestDir;

const SID: &str = "S-1-15-2-11-22-33-44-55-66-77";
const MASK: u32 = 0x1f01ff;
// What the system writes: explicit entries first, then the inherited ones, with and without flags.
const ROOT: &str =
    "D:PAI(A;OICI;FA;;;S-1-5-21-1-2-3-1001)(A;OICIID;FA;;;SY)(A;OICIID;0x1200a9;;;BU)";
const FILE: &str = "D:AI(A;ID;FA;;;S-1-5-21-1-2-3-1001)(A;ID;FA;;;SY)";
const ODD: &str = "D:P(A;;FA;;;S-1-5-21-1-2-3-1001)(D;;FW;;;BG)";

/// A fake store: the memory tree, plus a count of the descriptors set that a test may turn into a crash (a panic stands for the
/// process dying), and objects whose descriptor the account may not write.
struct Fake {
    tree: Memory,
    sets: Cell<usize>,
    crash_after_sets: Cell<Option<usize>>,
    /// Objects the account cannot write at all (a drive root, `C:\\Users` for a user who is not an administrator) or a store
    /// that refuses a write: reading one is fine.
    deny_set: RefCell<Vec<PathBuf>>,
}

impl Fake {
    fn new(tree: Memory) -> Fake {
        Fake {
            tree,
            sets: Cell::new(0),
            crash_after_sets: Cell::new(None),
            deny_set: RefCell::new(Vec::new()),
        }
    }

    /// The process dies when it is about to set its `n`th descriptor from now (0: the next one).
    fn crash_at_set(&self, n: usize) {
        self.crash_after_sets.set(Some(self.sets.get() + n));
    }

    fn no_crash(&self) {
        self.crash_after_sets.set(None);
    }

    fn snapshot(&self) -> BTreeMap<PathBuf, String> {
        self.tree
            .nodes
            .borrow()
            .iter()
            .map(|(path, node)| (path.clone(), node.dacl.clone()))
            .collect()
    }
}

impl Tree for Fake {
    fn facts(&self, path: &Path) -> Result<Facts, String> {
        self.tree.facts(path)
    }

    fn children(&self, path: &Path) -> Result<Vec<PathBuf>, String> {
        self.tree.children(path)
    }
}

impl Store for Fake {
    fn seen(&self, path: &Path) -> Result<Seen, String> {
        let facts = self.tree.facts(path)?;
        let dacl = self
            .tree
            .nodes
            .borrow()
            .get(path)
            .map(|node| node.dacl.clone())
            .ok_or("not found")?;

        Ok(Seen { facts, dacl })
    }

    fn edit(
        &self,
        path: &Path,
        decide: &mut dyn FnMut(&Seen) -> Result<Edit, String>,
    ) -> Result<Option<String>, String> {
        let seen = self.seen(path)?;

        match decide(&seen)? {
            Edit::Leave => Ok(None),
            Edit::Set(new) | Edit::Restore(new) => {
                if self.deny_set.borrow().iter().any(|denied| denied == path) {
                    return Err("access denied".into());
                }

                if self.crash_after_sets.get() == Some(self.sets.get()) {
                    panic!("the process was killed");
                }

                self.tree.nodes.borrow_mut().get_mut(path).unwrap().dacl = new.clone();
                self.sets.set(self.sets.get() + 1);

                Ok(Some(new))
            }
        }
    }

    fn exists(&self, path: &Path) -> bool {
        self.tree.nodes.borrow().contains_key(path)
    }
}

fn project() -> Fake {
    let tree = Memory::default();

    tree.dir("/p", ROOT);
    tree.file("/p/a.txt", 1, FILE);
    tree.file("/p/odd.txt", 1, ODD);
    tree.dir("/p/src", ROOT);
    tree.file("/p/src/b.rs", 1, FILE);
    tree.file("/p/src/store.bin", 3, FILE);
    tree.link("/p/out", ROOT);
    Fake::new(tree)
}

fn journal_path(dir: &TestDir) -> PathBuf {
    dir.path().join("journal.json")
}

fn no_profile() -> impl Fn(&str) -> Result<(), String> {
    |_| Ok(())
}

#[test]
fn a_grant_changes_only_what_can_be_changed_and_records_what_it_left_out() {
    let dir = TestDir::new("winconfine-journal-grant");
    let store = project();
    let mut journal = Journal::open(&journal_path(&dir)).unwrap();
    let granted = journal
        .grant(&store, Path::new("/p"), SID, MASK, 100, |_| {})
        .unwrap();

    // /p, a.txt, odd.txt, src, b.rs: five. The file with three names and the link are left out.
    assert_eq!(granted.changed, 5);
    assert!(granted.failed.is_empty());
    assert_eq!(granted.skipped.len(), 2);

    let after = store.snapshot();

    assert!(dacl::names(&after[Path::new("/p/a.txt")], SID));
    assert!(!dacl::names(&after[Path::new("/p/src/store.bin")], SID));
    assert!(!dacl::names(&after[Path::new("/p/out")], SID));
}

#[test]
fn a_journal_that_cannot_be_written_stops_the_grant_before_any_object_changes() {
    let dir = TestDir::new("winconfine-journal-unwritable");
    let store = project();
    let before = store.snapshot();
    // The journal's folder is not there, so the plan cannot be put down.
    let mut journal = Journal::open(&dir.path().join("missing").join("journal.json")).unwrap();
    let error = journal
        .grant(&store, Path::new("/p"), SID, MASK, 100, |_| {})
        .unwrap_err();

    assert!(error.contains("the journal cannot be written"), "{error}");
    assert_eq!(
        store.snapshot(),
        before,
        "an object changed without a journal"
    );
    assert!(journal.is_empty(), "the failed plan stayed in the journal");
}

#[test]
fn the_plan_is_in_the_file_before_the_first_object_changes() {
    let dir = TestDir::new("winconfine-journal-order");
    let store = project();
    let mut journal = Journal::open(&journal_path(&dir)).unwrap();
    let path = journal_path(&dir);

    journal
        .grant(&store, Path::new("/p"), SID, MASK, 100, |changed| {
            // Called with zero before any object changes, and after each: the file is already complete.
            let record: Record = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();

            assert_eq!(record.trees[0].objects.len(), 5, "after {changed} changes");
            assert_eq!(record.trees[0].objects[0].original, ROOT);
        })
        .unwrap();
}

#[test]
fn recovery_after_a_grant_puts_every_descriptor_back_exactly() {
    let dir = TestDir::new("winconfine-journal-recover");
    let store = project();
    let before = store.snapshot();

    Journal::open(&journal_path(&dir))
        .unwrap()
        .grant(&store, Path::new("/p"), SID, MASK, 100, |_| {})
        .unwrap();

    assert_ne!(store.snapshot(), before);

    let report = Journal::recover(&journal_path(&dir), &store, &no_profile()).unwrap();

    assert_eq!(report.failures, 0, "{:?}", report.lines);
    assert_eq!(store.snapshot(), before);
    assert!(
        !journal_path(&dir).exists(),
        "a finished recovery removes the journal"
    );
}

#[test]
fn a_crash_after_the_plan_is_written_but_before_any_change_leaves_nothing_granted() {
    let dir = TestDir::new("winconfine-journal-crash0");
    let store = project();
    let before = store.snapshot();

    store.crash_at_set(0);

    let crashed = catch_unwind(AssertUnwindSafe(|| {
        Journal::open(&journal_path(&dir)).unwrap().grant(
            &store,
            Path::new("/p"),
            SID,
            MASK,
            100,
            |_| {},
        )
    }));

    assert!(crashed.is_err());
    assert!(journal_path(&dir).exists());

    store.no_crash();

    let report = Journal::recover(&journal_path(&dir), &store, &no_profile()).unwrap();

    assert_eq!(report.failures, 0);
    assert_eq!(store.snapshot(), before);
}

#[test]
fn a_crash_at_any_point_of_the_grant_is_recovered_exactly() {
    for killed_after in 0..5 {
        let dir = TestDir::new(&format!("winconfine-journal-crash-{killed_after}"));
        let store = project();
        let before = store.snapshot();

        store.crash_at_set(killed_after);

        let _ = catch_unwind(AssertUnwindSafe(|| {
            Journal::open(&journal_path(&dir)).unwrap().grant(
                &store,
                Path::new("/p"),
                SID,
                MASK,
                100,
                |_| {},
            )
        }));

        store.no_crash();

        let report = Journal::recover(&journal_path(&dir), &store, &no_profile()).unwrap();

        assert_eq!(report.failures, 0, "killed after {killed_after}");
        assert_eq!(store.snapshot(), before, "killed after {killed_after}");

        // A second recovery has nothing left to do.
        assert!(!journal_path(&dir).exists());
    }
}

#[test]
fn a_recovery_that_is_itself_killed_finishes_at_the_next_start() {
    let dir = TestDir::new("winconfine-journal-crash-recovery");
    let store = project();
    let before = store.snapshot();

    Journal::open(&journal_path(&dir))
        .unwrap()
        .grant(&store, Path::new("/p"), SID, MASK, 100, |_| {})
        .unwrap();
    store.crash_at_set(2);

    let killed = catch_unwind(AssertUnwindSafe(|| {
        Journal::recover(&journal_path(&dir), &store, &no_profile())
    }));

    assert!(killed.is_err());
    assert!(
        journal_path(&dir).exists(),
        "a killed recovery leaves the journal"
    );
    assert_ne!(store.snapshot(), before);

    store.no_crash();

    let report = Journal::recover(&journal_path(&dir), &store, &no_profile()).unwrap();

    assert_eq!(report.failures, 0);
    assert_eq!(store.snapshot(), before);
}

#[test]
fn an_object_made_while_the_grant_stood_is_cleaned_and_keeps_the_rest_of_its_descriptor() {
    let dir = TestDir::new("winconfine-journal-created");
    let store = project();

    Journal::open(&journal_path(&dir))
        .unwrap()
        .grant(&store, Path::new("/p"), SID, MASK, 100, |_| {})
        .unwrap();

    // A file and a link made in the folder inherit the entry; neither is in the plan.
    let inherited = dacl::with_ace(FILE, SID, MASK, false).unwrap();

    store.tree.file("/p/new.txt", 1, &inherited);
    store.tree.link(
        "/p/new-link",
        &dacl::with_ace(ROOT, SID, MASK, true).unwrap(),
    );

    let report = Journal::recover(&journal_path(&dir), &store, &no_profile()).unwrap();

    assert_eq!(report.failures, 0, "{:?}", report.lines);

    let after = store.snapshot();

    assert_eq!(after[Path::new("/p/new.txt")], FILE);
    assert_eq!(after[Path::new("/p/new-link")], ROOT);
}

#[test]
fn a_tree_over_the_bound_is_refused_before_anything_is_written_or_changed() {
    let dir = TestDir::new("winconfine-journal-bound");
    let store = project();
    let before = store.snapshot();
    let mut journal = Journal::open(&journal_path(&dir)).unwrap();
    let error = journal
        .grant(&store, Path::new("/p"), SID, MASK, 3, |_| {})
        .unwrap_err();

    assert!(
        error.contains("too many to give access to one by one"),
        "{error}"
    );
    assert_eq!(store.snapshot(), before);
    assert!(!journal_path(&dir).exists());
}

#[test]
fn an_object_that_changed_after_the_plan_is_not_touched() {
    let dir = TestDir::new("winconfine-journal-changed");
    let store = project();
    let mut journal = Journal::open(&journal_path(&dir)).unwrap();
    let granted = journal
        .grant(&store, Path::new("/p"), SID, MASK, 100, |changed| {
            // Between the plan and the change of the objects, someone else rewrites one's descriptor.
            if changed == 0 {
                store
                    .tree
                    .nodes
                    .borrow_mut()
                    .get_mut(Path::new("/p/src/b.rs"))
                    .unwrap()
                    .dacl = "D:(A;;FA;;;WD)".into();
            }
        })
        .unwrap();

    assert_eq!(granted.failed.len(), 1);
    assert!(granted.failed[0].contains("changed after the plan"));
    assert_eq!(store.snapshot()[Path::new("/p/src/b.rs")], "D:(A;;FA;;;WD)");
}

#[test]
fn a_file_that_gained_a_name_after_the_plan_is_refused() {
    let dir = TestDir::new("winconfine-journal-gained");
    let store = project();
    let granted = Journal::open(&journal_path(&dir))
        .unwrap()
        .grant(&store, Path::new("/p"), SID, MASK, 100, |changed| {
            if changed == 0 {
                store
                    .tree
                    .nodes
                    .borrow_mut()
                    .get_mut(Path::new("/p/a.txt"))
                    .unwrap()
                    .facts
                    .links = 2;
            }
        })
        .unwrap();

    assert!(granted
        .failed
        .iter()
        .any(|failure| failure.contains("became a file with 2 names after the plan")));
    assert!(!dacl::names(&store.snapshot()[Path::new("/p/a.txt")], SID));
}

#[test]
fn a_failure_to_restore_keeps_the_journal_and_says_which_object() {
    let dir = TestDir::new("winconfine-journal-failure");
    let store = project();

    Journal::open(&journal_path(&dir))
        .unwrap()
        .grant(&store, Path::new("/p"), SID, MASK, 100, |_| {})
        .unwrap();
    store.deny_set.borrow_mut().push("/p/a.txt".into());

    let report = Journal::recover(&journal_path(&dir), &store, &no_profile()).unwrap();

    assert_eq!(report.failures, 1);
    assert!(report.lines[0].contains("/p/a.txt"), "{:?}", report.lines);
    assert!(journal_path(&dir).exists());

    // Once the object can be written again the next recovery finishes, and the objects done already are not touched.
    store.deny_set.borrow_mut().clear();

    let again = Journal::recover(&journal_path(&dir), &store, &no_profile()).unwrap();

    assert_eq!(again.failures, 0);
    assert!(!journal_path(&dir).exists());
}

#[test]
fn an_object_that_is_gone_is_counted_and_the_rest_is_restored() {
    let dir = TestDir::new("winconfine-journal-gone");
    let store = project();
    let before = store.snapshot();

    Journal::open(&journal_path(&dir))
        .unwrap()
        .grant(&store, Path::new("/p"), SID, MASK, 100, |_| {})
        .unwrap();
    store
        .tree
        .nodes
        .borrow_mut()
        .remove(Path::new("/p/odd.txt"));

    let report = Journal::recover(&journal_path(&dir), &store, &no_profile()).unwrap();

    assert_eq!(report.failures, 0);
    assert!(report.lines[0].contains("1 gone"), "{:?}", report.lines);

    let mut expected = before;

    expected.remove(Path::new("/p/odd.txt"));
    assert_eq!(store.snapshot(), expected);
}

#[test]
fn the_profile_and_the_scratch_folder_are_removed_by_a_recovery() {
    let dir = TestDir::new("winconfine-journal-profile");
    let store = project();
    let scratch = dir.path().join("scratch");
    let mut journal = Journal::open(&journal_path(&dir)).unwrap();

    std::fs::create_dir_all(scratch.join("run")).unwrap();
    std::fs::write(scratch.join("run/file"), "x").unwrap();
    journal.note_profile("neore-session-1").unwrap();
    journal.note_scratch(&scratch).unwrap();

    let deleted = RefCell::new(Vec::new());
    let report = Journal::recover(&journal_path(&dir), &store, &|name: &str| {
        deleted.borrow_mut().push(name.to_owned());

        Ok(())
    })
    .unwrap();

    assert_eq!(report.failures, 0);
    assert_eq!(*deleted.borrow(), ["neore-session-1"]);
    assert!(!scratch.exists());
    assert!(!journal_path(&dir).exists());
}

#[test]
fn a_profile_that_cannot_be_removed_keeps_the_journal() {
    let dir = TestDir::new("winconfine-journal-profile-kept");
    let store = project();
    let mut journal = Journal::open(&journal_path(&dir)).unwrap();

    journal.note_profile("neore-session-2").unwrap();

    let report = Journal::recover(&journal_path(&dir), &store, &|_: &str| {
        Err("in use".to_owned())
    })
    .unwrap();

    assert_eq!(report.failures, 1);
    assert!(journal_path(&dir).exists());
}

#[test]
fn an_unreadable_or_foreign_journal_is_an_error_not_an_empty_one() {
    let dir = TestDir::new("winconfine-journal-unreadable");

    std::fs::write(journal_path(&dir), b"not json").unwrap();
    assert!(Journal::open(&journal_path(&dir)).is_err());

    std::fs::write(
        journal_path(&dir),
        br#"{"version":99,"trees":[],"profile":null,"scratch":null}"#,
    )
    .unwrap();
    assert!(Journal::open(&journal_path(&dir))
        .unwrap_err()
        .contains("format"));
}

const ANCESTOR: &str = "D:PAI(A;;FA;;;SY)(A;OICIID;0x1200a9;;;BU)";
const RIGHTS: u32 = 0x0010_00A0;

/// `/a` and `/a/b` lie above the approved folder `/a/b/p`; `/a/other` is a sibling that is not ours.
fn ancestry() -> Fake {
    let tree = Memory::default();

    tree.dir("/a", ANCESTOR);
    tree.dir("/a/b", ANCESTOR);
    tree.dir("/a/b/p", ROOT);
    tree.file("/a/b/p/f.txt", 1, FILE);
    tree.file("/a/sibling.txt", 1, FILE);
    tree.dir("/a/other", ANCESTOR);
    Fake::new(tree)
}

fn above() -> Vec<PathBuf> {
    vec!["/a".into(), "/a/b".into()]
}

#[test]
fn an_ancestor_gets_one_entry_that_is_not_inherited_and_nothing_below_it_changes() {
    let dir = TestDir::new("winconfine-journal-ancestors");
    let store = ancestry();
    let before = store.snapshot();
    let granted = Journal::open(&journal_path(&dir))
        .unwrap()
        .grant_each(&store, Path::new("/a/b/p"), &above(), SID, RIGHTS, |_| {})
        .unwrap();

    assert_eq!((granted.changed, granted.failed.len()), (2, 0));

    let after = store.snapshot();

    for ancestor in ["/a", "/a/b"] {
        let text = &after[Path::new(ancestor)];

        assert!(dacl::names(text, SID), "{ancestor}: {text}");
        // No inheritance flags on the entry, and the rights are the ones asked for and no more.
        assert!(
            text.contains(&format!("(A;;0x{RIGHTS:x};;;{SID})")),
            "{text}"
        );
        assert!(!text.contains("OICI;0x100"), "{text}");
    }

    // Everything else is as it was: the approved folder and its file, the sibling, the other folder.
    for (path, text) in &before {
        if !["/a", "/a/b"].contains(&path.to_str().unwrap()) {
            assert_eq!(after.get(path), Some(text), "{} changed", path.display());
        }
    }
}

#[test]
fn recovery_puts_the_ancestors_back_exactly_and_never_walks_below_them() {
    let dir = TestDir::new("winconfine-journal-ancestors-recover");
    let store = ancestry();
    let before = store.snapshot();

    Journal::open(&journal_path(&dir))
        .unwrap()
        .grant_each(&store, Path::new("/a"), &above(), SID, RIGHTS, |_| {})
        .unwrap();

    // Something below an ancestor that names the same identity is not recovery's to touch: the entry did not inherit, so
    // nothing there can have come from this grant (and the walk below a drive root would be the whole disk).
    let foreign = dacl::with_ace(FILE, SID, 0x1200a9, false).unwrap();

    store.tree.file("/a/foreign.txt", 1, &foreign);

    let report = Journal::recover(&journal_path(&dir), &store, &no_profile()).unwrap();

    assert_eq!(report.failures, 0, "{:?}", report.lines);

    let mut after = store.snapshot();

    assert_eq!(
        after.remove(Path::new("/a/foreign.txt")).as_deref(),
        Some(foreign.as_str())
    );
    assert_eq!(after, before);
    assert!(!journal_path(&dir).exists());
}

#[test]
fn a_crash_at_any_point_of_the_ancestor_grant_is_recovered_exactly() {
    for killed_after in 0..2 {
        let dir = TestDir::new(&format!(
            "winconfine-journal-ancestors-crash-{killed_after}"
        ));
        let store = ancestry();
        let before = store.snapshot();

        store.crash_at_set(killed_after);

        let crashed = catch_unwind(AssertUnwindSafe(|| {
            Journal::open(&journal_path(&dir)).unwrap().grant_each(
                &store,
                Path::new("/a/b/p"),
                &above(),
                SID,
                RIGHTS,
                |_| {},
            )
        }));

        assert!(crashed.is_err());
        store.no_crash();

        let report = Journal::recover(&journal_path(&dir), &store, &no_profile()).unwrap();

        assert_eq!(report.failures, 0, "killed after {killed_after}");
        assert_eq!(store.snapshot(), before, "killed after {killed_after}");
    }
}

#[test]
fn a_session_that_granted_a_folder_and_its_ancestors_restores_the_second_before_the_first() {
    let dir = TestDir::new("winconfine-journal-both");
    let store = ancestry();
    let before = store.snapshot();
    let mut journal = Journal::open(&journal_path(&dir)).unwrap();

    journal
        .grant(&store, Path::new("/a/b/p"), SID, MASK, 100, |_| {})
        .unwrap();
    journal
        .grant_each(&store, Path::new("/a/b/p"), &above(), SID, RIGHTS, |_| {})
        .unwrap();

    let report = Journal::recover(&journal_path(&dir), &store, &no_profile()).unwrap();

    assert_eq!(report.failures, 0, "{:?}", report.lines);
    assert_eq!(store.snapshot(), before);
}

#[test]
fn a_link_a_file_and_an_unreadable_ancestor_are_left_out_and_listed() {
    let dir = TestDir::new("winconfine-journal-ancestors-left-out");
    let store = ancestry();

    store.tree.link("/a/link", ANCESTOR);
    store.tree.unreadable.borrow_mut().push("/a/other".into());

    let paths: Vec<PathBuf> = vec![
        "/a".into(),
        "/a/link".into(),
        "/a/sibling.txt".into(),
        "/a/other".into(),
        "/a/missing".into(),
    ];
    let granted = Journal::open(&journal_path(&dir))
        .unwrap()
        .grant_each(&store, Path::new("/a/b/p"), &paths, SID, RIGHTS, |_| {})
        .unwrap();

    assert_eq!(granted.changed, 1);

    let why: Vec<&str> = granted
        .skipped
        .iter()
        .map(|(_, why)| why.as_str())
        .collect();

    assert!(
        why.contains(&"a link to another place") && why.contains(&"not a folder"),
        "{why:?}"
    );
    assert_eq!(granted.skipped.len(), 4, "{why:?}");
}

#[test]
fn nothing_is_written_when_no_ancestor_can_be_changed() {
    let dir = TestDir::new("winconfine-journal-ancestors-none");
    let store = ancestry();
    let before = store.snapshot();
    let granted = Journal::open(&journal_path(&dir))
        .unwrap()
        .grant_each(
            &store,
            Path::new("/a/b/p"),
            &["/a/missing".into()],
            SID,
            RIGHTS,
            |_| {},
        )
        .unwrap();

    assert_eq!((granted.changed, granted.skipped.len()), (0, 1));
    assert!(!journal_path(&dir).exists());
    assert_eq!(store.snapshot(), before);
}

#[test]
fn an_ancestor_that_refuses_the_change_is_reported_and_the_others_still_get_it() {
    let dir = TestDir::new("winconfine-journal-ancestors-refused");
    let store = ancestry();
    let granted = Journal::open(&journal_path(&dir))
        .unwrap()
        .grant_each(
            &store,
            Path::new("/a/b/p"),
            &above(),
            SID,
            RIGHTS,
            |changed| {
                // Between the plan and the change, the first ancestor is rewritten by someone else.
                if changed == 0 {
                    store
                        .tree
                        .nodes
                        .borrow_mut()
                        .get_mut(Path::new("/a"))
                        .unwrap()
                        .dacl = "D:(A;;FA;;;WD)".into();
                }
            },
        )
        .unwrap();

    assert_eq!((granted.changed, granted.failed.len()), (1, 1));
    assert!(granted.failed[0].contains("/a:"), "{:?}", granted.failed);
}

#[test]
fn an_object_the_grant_could_not_change_does_not_fail_the_recovery() {
    let dir = TestDir::new("winconfine-journal-b1");
    let store = ancestry();
    let before = store.snapshot();

    store.deny_set.borrow_mut().extend(above());

    let granted = Journal::open(&journal_path(&dir))
        .unwrap()
        .grant_each(&store, Path::new("/a/b/p"), &above(), SID, RIGHTS, |_| {})
        .unwrap();

    assert_eq!((granted.changed, granted.failed.len()), (0, 2));

    let report = Journal::recover(&journal_path(&dir), &store, &no_profile()).unwrap();

    assert_eq!(report.failures, 0, "{:?}", report.lines);
    assert!(
        !journal_path(&dir).exists(),
        "a journal of objects nothing changed was kept"
    );
    assert_eq!(store.snapshot(), before);
}

#[test]
fn a_descriptor_the_person_changed_during_the_session_is_not_overwritten() {
    let dir = TestDir::new("winconfine-journal-b3a");
    let store = project();

    Journal::open(&journal_path(&dir))
        .unwrap()
        .grant(&store, Path::new("/p"), SID, MASK, 100, |_| {})
        .unwrap();

    // The person edits the permissions of a file while the session runs.
    let theirs = "D:P(A;;FA;;;S-1-5-21-1-2-3-1001)".to_owned();

    store
        .tree
        .nodes
        .borrow_mut()
        .get_mut(Path::new("/p/a.txt"))
        .unwrap()
        .dacl = theirs.clone();

    let report = Journal::recover(&journal_path(&dir), &store, &no_profile()).unwrap();

    assert_eq!(report.failures, 0, "{:?}", report.lines);
    assert_eq!(
        store.snapshot()[Path::new("/p/a.txt")],
        theirs,
        "the person's edit was undone"
    );
}

#[test]
fn two_files_whose_names_were_swapped_during_the_session_are_not_given_each_others_descriptors() {
    let dir = TestDir::new("winconfine-journal-b3b");
    let store = project();

    Journal::open(&journal_path(&dir))
        .unwrap()
        .grant(&store, Path::new("/p"), SID, MASK, 100, |_| {})
        .unwrap();

    // A command with delete and create rights swaps the names of `a.txt` and `odd.txt`: each name now leads to the other
    // file, with that file's own descriptor.
    {
        let mut nodes = store.tree.nodes.borrow_mut();
        let first = nodes.remove(Path::new("/p/a.txt")).unwrap();
        let second = nodes.remove(Path::new("/p/odd.txt")).unwrap();

        nodes.insert("/p/a.txt".into(), second);
        nodes.insert("/p/odd.txt".into(), first);
    }

    let swapped = store.snapshot();
    let report = Journal::recover(&journal_path(&dir), &store, &no_profile()).unwrap();

    assert!(report.complete(), "{:?}", report.lines);
    assert_eq!(report.replaced, 2, "{:?}", report.lines);
    for name in ["/p/a.txt", "/p/odd.txt"] {
        assert_eq!(
            store.snapshot()[Path::new(name)],
            swapped[Path::new(name)],
            "a recorded text was written over {name}"
        );
    }
}

#[test]
fn a_granted_file_that_gained_a_second_name_during_the_session_is_left_alone() {
    let dir = TestDir::new("winconfine-journal-b3-link");
    let store = project();

    Journal::open(&journal_path(&dir))
        .unwrap()
        .grant(&store, Path::new("/p"), SID, MASK, 100, |_| {})
        .unwrap();
    store
        .tree
        .nodes
        .borrow_mut()
        .get_mut(Path::new("/p/a.txt"))
        .unwrap()
        .facts
        .links = 2;

    let before = store.snapshot();
    let report = Journal::recover(&journal_path(&dir), &store, &no_profile()).unwrap();

    assert!(report.complete(), "{:?}", report.lines);
    assert_eq!(report.replaced, 1);
    assert_eq!(
        store.snapshot()[Path::new("/p/a.txt")],
        before[Path::new("/p/a.txt")]
    );
}

#[test]
fn a_granted_file_replaced_by_another_file_is_left_alone() {
    let dir = TestDir::new("winconfine-journal-b3-replaced");
    let store = project();

    Journal::open(&journal_path(&dir))
        .unwrap()
        .grant(&store, Path::new("/p"), SID, MASK, 100, |_| {})
        .unwrap();

    // The file is deleted and another made under its name, with the descriptor the grant had left (the same text).
    store
        .tree
        .nodes
        .borrow_mut()
        .get_mut(Path::new("/p/a.txt"))
        .unwrap()
        .facts
        .identity = (7, 7);

    let report = Journal::recover(&journal_path(&dir), &store, &no_profile()).unwrap();

    assert_eq!(report.replaced, 1);
    assert!(
        dacl::names(&store.snapshot()[Path::new("/p/a.txt")], SID),
        "another file was rewritten"
    );
}

#[test]
fn two_sessions_of_one_user_that_share_a_folder_each_take_out_only_their_own_entry() {
    const OTHER: &str = "S-1-15-2-99-98-97-96-95-94-93";

    let dir = TestDir::new("winconfine-journal-b3c");
    let store = ancestry();
    let before = store.snapshot();
    let (first, second) = (
        dir.path().join("first.json"),
        dir.path().join("second.json"),
    );

    Journal::open(&first)
        .unwrap()
        .grant_each(&store, Path::new("/a/b/p"), &above(), SID, RIGHTS, |_| {})
        .unwrap();
    // The second session (another data folder, its own profile) starts while the first lives: its "original" has the first's entry.
    Journal::open(&second)
        .unwrap()
        .grant_each(&store, Path::new("/a/b/p"), &above(), OTHER, RIGHTS, |_| {})
        .unwrap();

    // The first ends first: the second keeps its access.
    assert!(Journal::recover(&first, &store, &no_profile())
        .unwrap()
        .complete());

    for ancestor in ["/a", "/a/b"] {
        let text = &store.snapshot()[Path::new(ancestor)];

        assert!(
            dacl::names(text, OTHER) && !dacl::names(text, SID),
            "{ancestor}: {text}"
        );
    }

    // The second ends and leaves nothing, not even the first's entry it had recorded as an original.
    assert!(Journal::recover(&second, &store, &no_profile())
        .unwrap()
        .complete());
    assert_eq!(store.snapshot(), before);
}

#[cfg(unix)]
#[test]
fn a_name_that_is_not_valid_unicode_is_left_out_and_does_not_stop_the_grant_or_the_journal() {
    use std::os::unix::ffi::OsStrExt;

    let dir = TestDir::new("winconfine-journal-b7");
    let store = project();
    let odd: PathBuf = std::ffi::OsStr::from_bytes(b"/p/odd-\xff-name.txt").into();

    store.tree.file_at(odd.clone(), 1, FILE);

    let before = store.snapshot();
    let mut journal = Journal::open(&journal_path(&dir)).unwrap();
    let granted = journal
        .grant(&store, Path::new("/p"), SID, MASK, 100, |_| {})
        .unwrap();

    assert_eq!(granted.changed, 5);
    assert!(granted
        .skipped
        .iter()
        .any(|(path, why)| path == &odd && why.contains("not valid Unicode")));

    // The journal was written (the name is in it lossily) and reads back.
    let reread = Journal::open(&journal_path(&dir)).unwrap();

    assert!(reread.record.trees[0]
        .skipped
        .iter()
        .any(|(path, _)| path.contains("odd-")));

    // The same for the ancestors' grant.
    let ancestors = ancestry();

    ancestors.tree.dir_at(
        PathBuf::from(std::ffi::OsStr::from_bytes(b"/a/\xff-folder")),
        ANCESTOR,
    );

    let granted = Journal::open(&dir.path().join("second.json"))
        .unwrap()
        .grant_each(
            &ancestors,
            Path::new("/a/b/p"),
            &[
                PathBuf::from(std::ffi::OsStr::from_bytes(b"/a/\xff-folder")),
                "/a".into(),
            ],
            SID,
            RIGHTS,
            |_| {},
        )
        .unwrap();

    assert_eq!((granted.changed, granted.skipped.len()), (1, 1));
    assert!(Journal::recover(&journal_path(&dir), &store, &no_profile())
        .unwrap()
        .complete());
    assert_eq!(store.snapshot(), before);
}

#[test]
fn a_recovery_says_it_is_incomplete_when_an_object_cannot_be_written_back() {
    let dir = TestDir::new("winconfine-journal-complete");
    let store = project();

    Journal::open(&journal_path(&dir))
        .unwrap()
        .grant(&store, Path::new("/p"), SID, MASK, 100, |_| {})
        .unwrap();
    store.deny_set.borrow_mut().push("/p/a.txt".into());

    let report = Journal::recover(&journal_path(&dir), &store, &no_profile()).unwrap();

    assert!(!report.complete());
    assert_eq!(report.failures, 1);
}

#[test]
fn an_object_replaced_by_another_between_the_plan_and_the_change_is_not_touched() {
    let dir = TestDir::new("winconfine-journal-identity-after-plan");
    let store = project();
    let granted = Journal::open(&journal_path(&dir))
        .unwrap()
        .grant(&store, Path::new("/p"), SID, MASK, 100, |changed| {
            if changed == 0 {
                store
                    .tree
                    .nodes
                    .borrow_mut()
                    .get_mut(Path::new("/p/a.txt"))
                    .unwrap()
                    .facts
                    .identity = (9, 9);
            }
        })
        .unwrap();

    assert_eq!(granted.failed.len(), 1);
    assert!(
        granted.failed[0].contains("is another object than the plan saw"),
        "{:?}",
        granted.failed
    );
    assert!(!dacl::names(&store.snapshot()[Path::new("/p/a.txt")], SID));
}

#[test]
fn the_journal_writes_down_what_each_changed_object_holds_and_nothing_for_the_others() {
    let dir = TestDir::new("winconfine-journal-granted-text");
    let store = project();

    store.deny_set.borrow_mut().push("/p/a.txt".into());
    Journal::open(&journal_path(&dir))
        .unwrap()
        .grant(&store, Path::new("/p"), SID, MASK, 100, |_| {})
        .unwrap();

    let record = Journal::open(&journal_path(&dir)).unwrap().record;

    for object in &record.trees[0].objects {
        let held = store.snapshot()[object.path.as_path()].clone();

        if object.path == Path::new("/p/a.txt") {
            assert_eq!(object.granted, None, "an object that was not changed");
            assert_eq!(held, object.original);
        } else {
            assert_eq!(
                object.granted.as_deref(),
                Some(held.as_str()),
                "{}",
                object.path.display()
            );
        }
    }
}

#[test]
fn a_missing_journal_is_an_empty_one_and_recovering_it_does_nothing() {
    let dir = TestDir::new("winconfine-journal-missing");
    let store = project();
    let before = store.snapshot();

    assert!(Journal::open(&journal_path(&dir)).unwrap().is_empty());

    let report = Journal::recover(&journal_path(&dir), &store, &no_profile()).unwrap();

    assert_eq!(report.failures, 0);
    assert!(report.lines.is_empty());
    assert_eq!(store.snapshot(), before);
}
