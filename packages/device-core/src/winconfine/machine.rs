//! The one machine-wide entry an administrator may add so a standard user's project in a home folder can be entered (an opt-in for
//! managed machines, never part of a session): `ALL APPLICATION PACKAGES` gets [`ancestors::RIGHTS`] on the folder that holds the
//! home folders (`C:\Users`), that folder only, not inherited. Measured (`docs/agents/windows-confinement-measurements.md`, option C):
//! with it the shell enters the home folder, and taking it out again gave the descriptor back identical as text.
//!
//! The entry is standing: every container on the computer sees it, it outlives any session, and no session journal holds it (the
//! journal's entries are for one profile's SID, which is new each time). So it has its own two actions, [`allow`] and [`deny`], and
//! its own record: the descriptor found before the change. The record is **never trusted for what it writes**: a removal puts the
//! original back only when the folder's present descriptor is that original plus exactly our entry (or the original without the list's
//! auto-inherited flag, which an interrupted restore leaves), which it works out itself; a file that says anything else changes
//! nothing it did not make. Everything here runs on a [`Store`], so its tests run on every platform; `machine_cli.rs` is the Windows
//! arm (elevation, the machine's folders, the two subcommands).
//!
//! **While a Tier B session holds the folder, neither action runs.** A session's entry on `C:\Users` is there in the descriptor (a
//! profile's own entry, exactly [`ancestors::RIGHTS`]); a grant or a removal then would record or restore a descriptor that includes it
//! and could not give the baseline back. The two commands say so and change nothing, which is the smaller of the two ways out.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::ancestors::RIGHTS;
use super::dacl;
use super::journal::{Edit, Store};
use super::jsonfile::{read_versioned, write_synced, Versioned, Words};
use super::reach::ALL_APPLICATION_PACKAGES;
use crate::winpath;

/// How `ALL APPLICATION PACKAGES` is written when the entry is made (the descriptor reads back with its short name).
const SID: &str = "S-1-15-2-1";

/// The name of the record in the machine's program data folder.
pub const RECORD_FILE: &str = "home-folders-grant.json";

/// The command that removes the entry by hand, for a machine where this program cannot (`/remove` takes out every entry for the
/// trustee, so it is the person's call when one was made by hand as well).
pub const MANUAL_REMOVAL: &str = r#"icacls "<folder>" /remove "*S-1-15-2-1""#;

const VERSION: u32 = 1;

const CHANGED: &str = "the folder's permissions changed while they were being read";

const HELD: &str = "an agent session on this computer holds its own entry on this folder (it is running, or it ended without being recovered): end it, start the agent once more so it recovers, and run this again";

const WORDS: Words = Words {
    cannot_read: "the record of the grant cannot be read",
    unreadable: "the record of the grant is not one this program wrote",
    unknown_format: "the record of the grant has a format this build does not know",
};

/// What was on the folder before the entry was added.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct Record {
    pub version: u32,
    /// The folder, as the person's command named it.
    pub folder: String,
    /// The descriptor as the system gave it before the change, read raw.
    pub found: String,
}

impl Versioned for Record {
    fn version(&self) -> u32 {
        self.version
    }
}

/// What [`allow`] did.
#[derive(Debug, PartialEq, Eq)]
pub enum Allowed {
    /// The entry was added.
    Added,
    /// An entry that gives the same rights was already there (ours, or made by hand): nothing was changed and no record was made.
    AlreadyThere,
}

/// What [`deny`] did.
#[derive(Debug, PartialEq, Eq)]
pub enum Denied {
    /// The descriptor is back exactly as it was found.
    Restored,
    /// The folder had been changed since: only our entry was taken out and everything else stays.
    EntryRemoved,
    /// There was nothing of ours on the folder (taken out already). The record is gone.
    NothingToRemove,
    /// No record of a grant by this program. Nothing was changed; `foreign_entry` says whether an entry that gives the same rights is
    /// there all the same (made by hand, or by a record that was lost): that one is the person's to remove.
    NoRecord { foreign_entry: bool },
}

fn gives_rights(descriptor: &str) -> Option<bool> {
    dacl::allows(descriptor, &ALL_APPLICATION_PACKAGES, RIGHTS)
}

/// `current` without our entry, if it is exactly one of ours.
fn without_entry(current: &str) -> Option<String> {
    dacl::without_exact(current, &ALL_APPLICATION_PACKAGES, RIGHTS)
}

/// The same list of entries, and the same protection, whether or not the list is marked as auto-inherited (the flag the system drops
/// whenever a descriptor is set without asking for it again, and puts back when asked).
fn same_list(a: &str, b: &str) -> bool {
    let plain = |header: &str| header.replace("AI", "").replace("AR", "");

    match (dacl::split(a), dacl::split(b)) {
        (Some((header_a, entries_a)), Some((header_b, entries_b))) => {
            entries_a == entries_b && plain(header_a) == plain(header_b)
        }
        _ => false,
    }
}

fn read_record(path: &Path) -> Result<Option<Record>, String> {
    read_versioned(path, VERSION, &WORDS)
}

fn write_record(path: &Path, record: &Record) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(record).map_err(|error| error.to_string())?;

    write_synced(path, &bytes)
        .map_err(|error| format!("the record of the grant cannot be written: {error}"))
}

fn remove_record(path: &Path) -> Result<(), String> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!(
            "the record of the grant cannot be removed: {error}"
        )),
    }
}

/// Makes the folder read back as `text`, exactly, **if it still holds `expected`** (a folder that changed in between is an error, not a
/// write). The store puts the list's auto-inherited flag back when asked, which is what a restore is. Returns what the folder reads
/// as afterwards.
fn replace(
    store: &dyn Store,
    folder: &Path,
    expected: &str,
    text: &str,
) -> Result<Option<String>, String> {
    store.edit(folder, &mut |now| {
        if now.dacl != expected {
            return Err(CHANGED.into());
        }

        Ok(Edit::Restore(text.to_owned()))
    })
}

/// Adds the entry to `folder`, after writing down what it holds. A folder that already gives the container those rights is left
/// alone (no record: the entry is not ours to take out). Nothing is changed unless the record is on disk first.
pub fn allow(store: &dyn Store, folder: &Path, record_path: &Path) -> Result<Allowed, String> {
    let seen = store.seen(folder)?;

    if !seen.facts.dir || seen.facts.reparse {
        return Err(format!(
            "{} is not a folder (or is a link)",
            folder.display()
        ));
    }

    if dacl::profile_entries(&seen.dacl, RIGHTS) > 0 {
        return Err(HELD.into());
    }

    if gives_rights(&seen.dacl) == Some(true) {
        return Ok(Allowed::AlreadyThere);
    }

    let wanted = dacl::with_ace(&seen.dacl, SID, RIGHTS, false)
        .ok_or_else(|| "the folder's permissions have no list of entries to add to".to_owned())?;
    let found = seen.dacl;

    write_record(
        record_path,
        &Record {
            version: VERSION,
            folder: folder.to_string_lossy().into_owned(),
            found: found.clone(),
        },
    )?;

    match replace(store, folder, &found, &wanted) {
        Ok(Some(_)) => Ok(Allowed::Added),
        other => {
            // Not changed: a record of a grant that did not happen would only confuse the removal.
            if store.seen(folder).is_ok_and(|seen| seen.dacl == found) {
                let _ = remove_record(record_path);
            }

            other.and(Err("the folder's permissions were left as they were".into()))
        }
    }
}

/// Takes the entry out of `folder` again, exactly. The record says what the folder held before; it is used only to confirm what the
/// folder holds now is that plus our entry, never as text to write on its own. An earlier removal that stopped between its two writes
/// (the first drops the auto-inherited flag, the second asks for it again) is finished here, and the record stays until the folder
/// reads back as it was found.
pub fn deny(store: &dyn Store, folder: &Path, record_path: &Path) -> Result<Denied, String> {
    let Some(record) = read_record(record_path)? else {
        let seen = store.seen(folder)?;

        return Ok(Denied::NoRecord {
            foreign_entry: gives_rights(&seen.dacl) == Some(true),
        });
    };

    if !winpath::same(Path::new(&record.folder), folder) {
        return Err(format!(
            "the record is for {}, not for {}: nothing was changed",
            record.folder,
            folder.display()
        ));
    }

    let current = store.seen(folder)?.dacl;

    if dacl::profile_entries(&current, RIGHTS) > 0 {
        return Err(HELD.into());
    }

    if current == record.found {
        remove_record(record_path)?;

        return Ok(Denied::NothingToRemove);
    }

    let without = without_entry(&current);
    let as_found = |text: &str| same_list(text, &record.found);

    // The original plus our entry, or the original with the flag an interrupted restore left off: put the original back as it was read,
    // flags and all, and check it reads back as it was found. The record goes only then.
    if without.as_deref().is_some_and(as_found) || (without.is_none() && as_found(&current)) {
        let now = replace(store, folder, &current, &record.found)?;

        if now.as_deref() != Some(record.found.as_str()) {
            return Err("the entry was taken out, but the folder's permissions do not read back exactly as they were found (the record is kept)".into());
        }

        remove_record(record_path)?;

        return Ok(Denied::Restored);
    }

    // Someone changed the folder's permissions since: take out only what we added, and leave the rest as it is now.
    let Some(without) = without else {
        remove_record(record_path)?;

        return Ok(Denied::NothingToRemove);
    };

    replace(store, folder, &current, &without)?;
    remove_record(record_path)?;

    Ok(Denied::EntryRemoved)
}

/// Whether the folder carries an entry that gives the container the rights (ours or not): what the app may count on.
pub fn is_in_place(store: &dyn Store, folder: &Path) -> bool {
    store
        .seen(folder)
        .is_ok_and(|seen| gives_rights(&seen.dacl) == Some(true))
}

/// The folder that holds the home folders, from the system's own settings (never an environment variable): where profiles live,
/// relocated ones too.
#[cfg(windows)]
pub fn users_folder() -> Option<PathBuf> {
    super::win::profiles_folder().ok()
}

/// The record's path in a program data folder.
pub fn record_path(data_folder: &Path) -> PathBuf {
    data_folder.join(RECORD_FILE)
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use super::super::journal::Seen;
    use super::super::tree::{Facts, Tree};
    use super::*;
    use crate::test_dir::TestDir;

    /// One folder with a descriptor, and the system's way of setting it: a plain set drops the auto-inherited flag, and a restore sets
    /// it in **two writes** (the first drops the flag, the second asks for it again), either of which a test may make fail, as a kill
    /// between them does.
    struct One {
        dacl: RefCell<String>,
        sets: RefCell<usize>,
        refuse: bool,
        /// The second write of a restore fails (the process was killed, or the system refused).
        second_write_fails: RefCell<bool>,
        /// The second write of a restore is accepted and changes nothing: the flag never comes back.
        flag_never_comes_back: RefCell<bool>,
    }

    impl One {
        fn new(dacl: &str) -> One {
            One {
                dacl: RefCell::new(dacl.to_owned()),
                sets: RefCell::new(0),
                refuse: false,
                second_write_fails: RefCell::new(false),
                flag_never_comes_back: RefCell::new(false),
            }
        }

        fn facts() -> Facts {
            Facts {
                dir: true,
                reparse: false,
                links: 1,
                identity: (1, 1),
            }
        }

        fn lose_the_flag(text: &str) -> String {
            text.replacen("D:PAI", "D:P", 1)
        }
    }

    impl Tree for One {
        fn facts(&self, _: &Path) -> Result<Facts, String> {
            Ok(One::facts())
        }

        fn children(&self, _: &Path) -> Result<Vec<PathBuf>, String> {
            Ok(Vec::new())
        }
    }

    impl Store for One {
        fn seen(&self, _: &Path) -> Result<Seen, String> {
            Ok(Seen {
                facts: One::facts(),
                dacl: self.dacl.borrow().clone(),
            })
        }

        fn edit(
            &self,
            path: &Path,
            decide: &mut dyn FnMut(&Seen) -> Result<Edit, String>,
        ) -> Result<Option<String>, String> {
            let seen = self.seen(path)?;
            let (text, exact) = match decide(&seen)? {
                Edit::Leave => return Ok(None),
                Edit::Set(text) => (text, false),
                Edit::Restore(text) => (text, true),
            };

            if self.refuse {
                return Err("access denied".into());
            }

            *self.sets.borrow_mut() += 1;
            *self.dacl.borrow_mut() = One::lose_the_flag(&text);

            if exact && *self.dacl.borrow() != text {
                if *self.second_write_fails.borrow() {
                    return Err("the second write was refused".into());
                }

                if *self.flag_never_comes_back.borrow() {
                    return Ok(Some(self.dacl.borrow().clone()));
                }

                *self.sets.borrow_mut() += 1;
                *self.dacl.borrow_mut() = text;
            }

            Ok(Some(self.dacl.borrow().clone()))
        }

        fn exists(&self, _: &Path) -> bool {
            true
        }
    }

    // What the system writes for a folder like `C:\Users`: protected, no entry for the containers.
    const USERS: &str = "D:PAI(A;;FA;;;SY)(A;OICIIO;GA;;;SY)(A;;FA;;;BA)(A;OICIIO;GA;;;BA)(A;;0x1200a9;;;BU)(A;OICIIO;GXGR;;;BU)(A;;0x1200a9;;;WD)";
    // The same with the entry as the system reads it back (the short name of the trustee).
    const USERS_WITH: &str = "D:PAI(A;;FA;;;SY)(A;OICIIO;GA;;;SY)(A;;FA;;;BA)(A;OICIIO;GA;;;BA)(A;;0x1200a9;;;BU)(A;OICIIO;GXGR;;;BU)(A;;0x1200a9;;;WD)(A;;0x1000a0;;;AC)";
    // A running agent's own entry, for a profile of its own.
    const SESSION_ENTRY: &str = "(A;;0x1000a0;;;S-1-15-2-11-22-33-44-55-66-77)";

    fn folder() -> PathBuf {
        PathBuf::from(r"C:\Users")
    }

    #[test]
    fn the_entry_is_added_after_the_record_and_is_the_narrowest_one_that_worked() {
        let dir = TestDir::new("winconfine-machine-allow");
        let record = record_path(dir.path());
        let store = One::new(USERS);

        assert_eq!(allow(&store, &folder(), &record).unwrap(), Allowed::Added);

        // This folder only (no inheritance flags), and exactly SYNCHRONIZE | FILE_READ_ATTRIBUTES | FILE_TRAVERSE for the containers,
        // and nothing else about the folder changed, the auto-inherited flag included.
        let now = store.dacl.borrow().clone();
        let entry = now.rsplit('(').next().unwrap().trim_end_matches(')');

        assert_eq!(entry, "A;;0x1000a0;;;S-1-15-2-1");
        assert!(now.starts_with("D:PAI("), "{now}");
        assert_eq!(dacl::without_ace(&now, SID).as_deref(), Some(USERS));

        let saved = read_record(&record).unwrap().unwrap();

        assert_eq!(saved.found, USERS);
        assert_eq!(saved.folder, r"C:\Users");
    }

    #[test]
    fn allowing_twice_changes_nothing_the_second_time() {
        let dir = TestDir::new("winconfine-machine-twice");
        let record = record_path(dir.path());
        let store = One::new(USERS);

        allow(&store, &folder(), &record).unwrap();

        let (once, sets) = (store.dacl.borrow().clone(), *store.sets.borrow());

        assert_eq!(
            allow(&store, &folder(), &record).unwrap(),
            Allowed::AlreadyThere
        );
        assert_eq!(
            (store.dacl.borrow().clone(), *store.sets.borrow()),
            (once, sets)
        );
        // Still the original in the record: the second call did not overwrite it with a descriptor that has our entry.
        assert_eq!(read_record(&record).unwrap().unwrap().found, USERS);
    }

    #[test]
    fn an_entry_that_gives_the_rights_already_is_left_alone_and_no_record_is_made() {
        let dir = TestDir::new("winconfine-machine-foreign");
        let record = record_path(dir.path());

        for existing in [USERS_WITH, "D:PAI(A;;FA;;;SY)(A;OICI;0x1200a9;;;AC)"] {
            let store = One::new(existing);

            assert_eq!(
                allow(&store, &folder(), &record).unwrap(),
                Allowed::AlreadyThere
            );
            assert_eq!(*store.sets.borrow(), 0);
            assert!(read_record(&record).unwrap().is_none());
            // And a removal then has no record to go by: it changes nothing and says an entry is there.
            assert_eq!(
                deny(&store, &folder(), &record).unwrap(),
                Denied::NoRecord {
                    foreign_entry: true
                }
            );
            assert_eq!(store.dacl.borrow().as_str(), existing);
        }
    }

    #[test]
    fn the_removal_restores_the_descriptor_exactly_and_a_second_removal_changes_nothing() {
        let dir = TestDir::new("winconfine-machine-deny");
        let record = record_path(dir.path());
        let store = One::new(USERS);

        allow(&store, &folder(), &record).unwrap();

        assert_eq!(deny(&store, &folder(), &record).unwrap(), Denied::Restored);
        assert_eq!(store.dacl.borrow().as_str(), USERS);
        assert!(!record.exists());

        let sets = *store.sets.borrow();

        assert_eq!(
            deny(&store, &folder(), &record).unwrap(),
            Denied::NoRecord {
                foreign_entry: false
            }
        );
        assert_eq!(*store.sets.borrow(), sets);
    }

    #[test]
    fn a_removal_that_stopped_between_its_two_writes_is_finished_by_the_next_one_and_the_record_stays_until_then(
    ) {
        let dir = TestDir::new("winconfine-machine-halfway");
        let record = record_path(dir.path());
        let store = One::new(USERS);

        allow(&store, &folder(), &record).unwrap();

        // The first write took the entry out and dropped the flag; the second never happened.
        *store.second_write_fails.borrow_mut() = true;

        assert!(deny(&store, &folder(), &record).is_err());
        assert_eq!(store.dacl.borrow().as_str(), One::lose_the_flag(USERS));
        assert!(
            record.exists(),
            "the record must stay until the folder reads back as found"
        );

        // The retry finds the entry gone and the flag off: not "nothing to remove".
        *store.second_write_fails.borrow_mut() = false;

        assert_eq!(deny(&store, &folder(), &record).unwrap(), Denied::Restored);
        assert_eq!(store.dacl.borrow().as_str(), USERS);
        assert!(!record.exists());
    }

    #[test]
    fn a_removal_that_does_not_read_back_as_found_keeps_the_record_and_says_so() {
        let dir = TestDir::new("winconfine-machine-readback");
        let record = record_path(dir.path());
        let store = One::new(USERS);

        allow(&store, &folder(), &record).unwrap();
        *store.flag_never_comes_back.borrow_mut() = true;

        let refused = deny(&store, &folder(), &record).unwrap_err();

        assert!(refused.contains("do not read back exactly"), "{refused}");
        assert!(record.exists());
    }

    #[test]
    fn an_entry_taken_out_by_hand_leaves_no_entry_and_no_record_and_a_folder_with_other_changes_keeps_its_path(
    ) {
        let dir = TestDir::new("winconfine-machine-gone");
        let record = record_path(dir.path());
        let store = One::new(USERS);

        allow(&store, &folder(), &record).unwrap();

        // Removed by hand, the flag intact: the descriptor is the original again.
        *store.dacl.borrow_mut() = USERS.to_owned();

        assert_eq!(
            deny(&store, &folder(), &record).unwrap(),
            Denied::NothingToRemove
        );
        assert!(!record.exists());

        // Removed by hand and the folder changed after that: there is no entry of ours to take out either, and the change stays.
        allow(&store, &folder(), &record).unwrap();
        *store.dacl.borrow_mut() = format!("{USERS}(A;;FA;;;S-1-5-21-1-2-3-1001)");

        assert_eq!(
            deny(&store, &folder(), &record).unwrap(),
            Denied::NothingToRemove
        );
        assert!(store.dacl.borrow().contains("S-1-5-21-1-2-3-1001"));
        assert!(!record.exists());
    }

    #[test]
    fn a_folder_changed_since_loses_only_our_entry_and_keeps_its_header() {
        let dir = TestDir::new("winconfine-machine-edited");
        let record = record_path(dir.path());
        let store = One::new(USERS);

        allow(&store, &folder(), &record).unwrap();

        // An administrator added another entry meanwhile, and one of their own for the same trustee that must stay.
        let edited = format!(
            "{}(A;;FA;;;S-1-5-21-1-2-3-1001)(A;OICI;0x1200a9;;;AC)",
            store.dacl.borrow()
        );

        *store.dacl.borrow_mut() = edited;

        assert_eq!(
            deny(&store, &folder(), &record).unwrap(),
            Denied::EntryRemoved
        );

        let now = store.dacl.borrow().clone();

        assert!(now.starts_with("D:PAI("), "{now}");
        assert!(
            now.contains("S-1-5-21-1-2-3-1001") && now.contains("(A;OICI;0x1200a9;;;AC)"),
            "{now}"
        );
        assert!(!now.contains("0x1000a0"), "{now}");
        assert!(!record.exists());
    }

    #[test]
    fn a_record_that_lies_cannot_make_the_removal_write_a_descriptor_of_its_own() {
        let dir = TestDir::new("winconfine-machine-forged");
        let record = record_path(dir.path());
        let store = One::new(USERS);

        allow(&store, &folder(), &record).unwrap();

        // A file written by someone else: `found` is a descriptor that gives Everyone full control.
        write_record(
            &record,
            &Record {
                version: VERSION,
                folder: r"C:\Users".into(),
                found: "D:P(A;OICI;FA;;;WD)".into(),
            },
        )
        .unwrap();

        // What is on the folder is the real original plus our entry, which is not what the forged file says, so only our entry goes.
        assert_eq!(
            deny(&store, &folder(), &record).unwrap(),
            Denied::EntryRemoved
        );
        assert_eq!(store.dacl.borrow().as_str(), USERS);
        assert!(!store.dacl.borrow().contains("(A;OICI;FA;;;WD)"));
    }

    #[test]
    fn a_record_for_another_folder_or_one_that_is_not_ours_is_refused_and_nothing_changes() {
        let dir = TestDir::new("winconfine-machine-refused");
        let record = record_path(dir.path());
        let store = One::new(USERS_WITH);

        write_record(
            &record,
            &Record {
                version: VERSION,
                folder: r"D:\Elsewhere".into(),
                found: USERS.into(),
            },
        )
        .unwrap();

        assert!(deny(&store, &folder(), &record)
            .unwrap_err()
            .contains("not for"));
        assert_eq!(store.dacl.borrow().as_str(), USERS_WITH);

        std::fs::write(&record, b"{\"version\":99}").unwrap();
        assert!(deny(&store, &folder(), &record).is_err());

        std::fs::write(&record, b"not json").unwrap();
        assert!(deny(&store, &folder(), &record)
            .unwrap_err()
            .contains("not one this program wrote"));
        assert_eq!(store.dacl.borrow().as_str(), USERS_WITH);
    }

    #[test]
    fn a_grant_the_store_refuses_leaves_no_record_and_no_change() {
        let dir = TestDir::new("winconfine-machine-denied");
        let record = record_path(dir.path());
        let mut store = One::new(USERS);

        store.refuse = true;

        assert!(allow(&store, &folder(), &record).is_err());
        assert_eq!(store.dacl.borrow().as_str(), USERS);
        assert!(!record.exists());
    }

    #[test]
    fn a_record_left_by_a_grant_killed_before_the_change_is_removed_by_the_removal() {
        let dir = TestDir::new("winconfine-machine-crash");
        let record = record_path(dir.path());
        let store = One::new(USERS);

        write_record(
            &record,
            &Record {
                version: VERSION,
                folder: r"C:\Users".into(),
                found: USERS.into(),
            },
        )
        .unwrap();

        assert_eq!(
            deny(&store, &folder(), &record).unwrap(),
            Denied::NothingToRemove
        );
        assert_eq!(store.dacl.borrow().as_str(), USERS);
        assert!(!record.exists());
    }

    #[test]
    fn neither_action_runs_while_a_session_holds_its_own_entry_on_the_folder() {
        let dir = TestDir::new("winconfine-machine-held");
        let record = record_path(dir.path());

        // A grant: the descriptor it would record includes the session's entry, which the session's end takes out again.
        let held = format!("{USERS}{SESSION_ENTRY}");
        let store = One::new(&held);

        assert!(allow(&store, &folder(), &record)
            .unwrap_err()
            .contains("holds its own entry"));
        assert_eq!(*store.sets.borrow(), 0);
        assert!(!record.exists());

        // A removal: the same, and the record stays for when the session is gone.
        let store = One::new(USERS);

        allow(&store, &folder(), &record).unwrap();

        let with_session = format!("{}{SESSION_ENTRY}", store.dacl.borrow());

        *store.dacl.borrow_mut() = with_session.clone();

        let sets = *store.sets.borrow();

        assert!(deny(&store, &folder(), &record)
            .unwrap_err()
            .contains("holds its own entry"));
        assert_eq!(
            (store.dacl.borrow().clone(), *store.sets.borrow()),
            (with_session, sets)
        );
        assert!(record.exists());

        // The session ended: its entry is gone, and the removal goes through.
        *store.dacl.borrow_mut() = USERS_WITH.to_owned();

        assert_eq!(deny(&store, &folder(), &record).unwrap(), Denied::Restored);
        assert_eq!(store.dacl.borrow().as_str(), USERS);
    }

    #[test]
    fn a_folder_that_has_no_list_of_entries_is_not_edited() {
        let dir = TestDir::new("winconfine-machine-nolist");
        let record = record_path(dir.path());
        let store = One::new("D:");

        assert!(allow(&store, &folder(), &record).is_err());
        assert_eq!(*store.sets.borrow(), 0);
        assert!(!record.exists());
    }

    /// On a real folder and the real store: the entry reads back with the system's short name for the trustee, and the removal gives
    /// back the descriptor character for character, flags included.
    #[cfg(windows)]
    #[test]
    fn on_a_real_folder_the_grant_and_its_removal_restore_the_descriptor_exactly() {
        use super::super::win::Disk;

        let dir = TestDir::new("winconfine-machine-real").canonical();
        let folder = dir.path().join("home-folders");
        let record = record_path(dir.path());

        std::fs::create_dir_all(&folder).unwrap();

        let before = Disk.dacl(&folder).unwrap();

        assert_eq!(allow(&Disk, &folder, &record).unwrap(), Allowed::Added);

        let during = Disk.dacl(&folder).unwrap();

        assert!(
            during.contains("0x1000a0")
                && (dacl::names(&during, "AC") || dacl::names(&during, SID)),
            "{during}"
        );
        assert!(is_in_place(&Disk, &folder));
        assert_eq!(
            allow(&Disk, &folder, &record).unwrap(),
            Allowed::AlreadyThere
        );
        assert_eq!(deny(&Disk, &folder, &record).unwrap(), Denied::Restored);
        assert_eq!(Disk.dacl(&folder).unwrap(), before);
        assert!(!record.exists());
        assert_eq!(
            deny(&Disk, &folder, &record).unwrap(),
            Denied::NoRecord {
                foreign_entry: false
            }
        );
        assert_eq!(Disk.dacl(&folder).unwrap(), before);
    }

    #[test]
    fn the_record_survives_a_round_trip_and_the_manual_command_names_the_trustee() {
        let dir = TestDir::new("winconfine-machine-record");
        let path = record_path(dir.path());
        let record = Record {
            version: VERSION,
            folder: r"C:\Users".into(),
            found: USERS.into(),
        };

        write_record(&path, &record).unwrap();

        assert_eq!(read_record(&path).unwrap().unwrap(), record);
        assert_eq!(read_record(&dir.path().join("none.json")).unwrap(), None);
        assert!(MANUAL_REMOVAL.contains("S-1-15-2-1") && MANUAL_REMOVAL.contains("/remove"));
        assert!(is_in_place(&One::new(USERS_WITH), &folder()));
        assert!(!is_in_place(&One::new(USERS), &folder()));
    }
}
