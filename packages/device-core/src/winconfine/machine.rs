//! The one machine-wide entry an administrator may add so a standard user's project in a home folder can be entered (an opt-in for
//! managed machines, never part of a session): `ALL APPLICATION PACKAGES` gets [`ancestors::RIGHTS`] on the folder that holds the
//! home folders (`C:\Users`), that folder only, not inherited. Measured (`docs/agents/windows-confinement.md`, option C): with it the
//! shell enters the home folder, and taking it out again gave the descriptor back identical as text.
//!
//! The entry is standing: every container on the computer sees it, it outlives any session, and no session journal holds it (the
//! journal's entries are for one profile's SID, which is new each time). So it has its own two actions, [`allow`] and [`deny`], and
//! its own record: the descriptor found before the change, and the one the change left. The record is **never trusted for what it
//! writes**: a removal puts the original back only when the folder's present descriptor is that original plus exactly our entry, which
//! it works out itself; a file that says anything else changes nothing it did not make (the folder's descriptor is ours to write only
//! as far as the entry we added). Everything here runs on a [`Store`], so its tests run on every platform; `machine_cli.rs` is the
//! Windows arm (elevation, the machine's folders, the two subcommands).

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::ancestors::RIGHTS;
use super::dacl;
use super::journal::{Edit, Store};
use super::reach::ALL_APPLICATION_PACKAGES;

/// How `ALL APPLICATION PACKAGES` is written when the entry is made (the descriptor reads back with its short name).
const SID: &str = "S-1-15-2-1";

/// The name of the record in the machine's program data folder.
pub const RECORD_FILE: &str = "home-folders-grant.json";

/// The command that removes the entry by hand, for a machine where this program cannot (`/remove` takes out every entry for the
/// trustee, so it is the person's call when one was made by hand as well).
pub const MANUAL_REMOVAL: &str = r#"icacls "<folder>" /remove "*S-1-15-2-1""#;

const VERSION: u32 = 1;

/// What was on the folder before the entry was added, and what it held after.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct Record {
    pub version: u32,
    /// The folder, as the person's command named it.
    pub folder: String,
    /// The descriptor as the system gave it before the change, read raw.
    pub found: String,
    /// What the folder held right after the change. `None` until it is known (a crash between the change and the note).
    pub left: Option<String>,
}

/// What [`allow`] did.
#[derive(Debug, PartialEq, Eq)]
pub enum Allowed {
    /// The entry was added.
    Added { left: String },
    /// An entry that gives the same rights was already there (ours, or made by hand): nothing was changed and no record was made.
    AlreadyThere,
}

/// What [`deny`] did.
#[derive(Debug, PartialEq, Eq)]
pub enum Denied {
    /// The descriptor was as it was found plus our entry: it is back exactly as it was found.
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

/// `found` with our entry added: the descriptor the folder holds once the entry is in.
fn with_entry(found: &str) -> Option<String> {
    dacl::with_ace(found, SID, RIGHTS, false)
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
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("the record of the grant cannot be read: {error}")),
    };
    let record: Record = serde_json::from_slice(&bytes)
        .map_err(|_| "the record of the grant is not one this program wrote".to_owned())?;

    if record.version != VERSION {
        return Err("the record of the grant has a format this build does not know".into());
    }

    Ok(Some(record))
}

/// Written beside itself, synced, then renamed into place: a crash leaves the old record or the new one.
fn write_record(path: &Path, record: &Record) -> Result<(), String> {
    use std::io::Write;

    let temporary = path.with_extension("tmp");
    let bytes = serde_json::to_vec_pretty(record).map_err(|error| error.to_string())?;
    let write = || -> std::io::Result<()> {
        let mut file = std::fs::File::create(&temporary)?;

        file.write_all(&bytes)?;
        file.sync_all()?;

        std::fs::rename(&temporary, path)
    };

    write().map_err(|error| format!("the record of the grant cannot be written: {error}"))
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

    if gives_rights(&seen.dacl) == Some(true) {
        return Ok(Allowed::AlreadyThere);
    }

    let wanted = with_entry(&seen.dacl)
        .ok_or_else(|| "the folder's permissions have no list of entries to add to".to_owned())?;
    let found = seen.dacl.clone();
    let mut record = Record {
        version: VERSION,
        folder: folder.to_string_lossy().into_owned(),
        found: found.clone(),
        left: None,
    };

    write_record(record_path, &record)?;

    let changed = store.edit(folder, &mut |now| {
        if now.dacl != found {
            return Err("the folder's permissions changed while they were being read".into());
        }

        // `Restore`, not `Set`: a plain set makes the system drop the list's auto-inherited flag, and the grant must change that one entry
        // and nothing else about the folder.
        Ok(Edit::Restore(wanted.clone()))
    });

    let left = match changed {
        Ok(Some(left)) => left,
        Ok(None) => {
            let _ = remove_record(record_path);

            return Err("the folder's permissions were left as they were".into());
        }
        Err(error) => {
            // Not changed: a record of a grant that did not happen would only confuse the removal.
            if store.seen(folder).is_ok_and(|seen| seen.dacl == found) {
                let _ = remove_record(record_path);
            }

            return Err(error);
        }
    };

    record.left = Some(left.clone());

    // A record that cannot be completed still has `found`, which is all a removal needs.
    let _ = write_record(record_path, &record);

    Ok(Allowed::Added { left })
}

/// Takes the entry out of `folder` again, exactly. The record says what the folder held before; it is used only to confirm what the
/// folder holds now is that plus our entry, never as text to write on its own.
pub fn deny(store: &dyn Store, folder: &Path, record_path: &Path) -> Result<Denied, String> {
    let Some(record) = read_record(record_path)? else {
        let seen = store.seen(folder)?;

        return Ok(Denied::NoRecord {
            foreign_entry: gives_rights(&seen.dacl) == Some(true),
        });
    };

    if !super::reach::same_folder(&record.folder, &folder.to_string_lossy()) {
        return Err(format!(
            "the record is for {}, not for {}: nothing was changed",
            record.folder,
            folder.display()
        ));
    }

    let seen = store.seen(folder)?;

    if seen.dacl == record.found {
        remove_record(record_path)?;

        return Ok(Denied::NothingToRemove);
    }

    // The original plus our entry (and nothing but the auto-inherited flag may differ): put the original back as it was read, flags and
    // all, and check it reads back as it was found.
    if without_entry(&seen.dacl).is_some_and(|rest| same_list(&rest, &record.found)) {
        let found = record.found.clone();
        let current = seen.dacl.clone();
        let now = store.edit(folder, &mut |now| {
            if now.dacl != current {
                return Err("the folder's permissions changed while they were being read".into());
            }

            Ok(Edit::Restore(found.clone()))
        })?;

        if now.as_deref() != Some(record.found.as_str()) {
            return Err("the entry was taken out, but the folder's permissions do not read back exactly as they were found (the record is kept)".into());
        }

        remove_record(record_path)?;

        return Ok(Denied::Restored);
    }

    // Someone changed the folder's permissions since: take out only what we added, and leave the rest as it is now.
    let Some(without) = without_entry(&seen.dacl) else {
        remove_record(record_path)?;

        return Ok(Denied::NothingToRemove);
    };
    let current = seen.dacl.clone();

    store.edit(folder, &mut |now| {
        if now.dacl != current {
            return Err("the folder's permissions changed while they were being read".into());
        }

        Ok(Edit::Restore(without.clone()))
    })?;
    remove_record(record_path)?;

    Ok(Denied::EntryRemoved)
}

/// Whether the folder carries an entry that gives the container the rights (ours or not): what the app may count on.
pub fn is_in_place(store: &dyn Store, folder: &Path) -> bool {
    store
        .seen(folder)
        .is_ok_and(|seen| gives_rights(&seen.dacl) == Some(true))
}

/// The folder that holds the home folders: the parent of the public profile, else `<system drive>\Users`. `None` where neither
/// variable is set (off Windows, mostly).
pub fn users_folder() -> Option<PathBuf> {
    std::env::var_os("PUBLIC")
        .and_then(|public| Path::new(&public).parent().map(Path::to_path_buf))
        .filter(|parent| parent.parent().is_some())
        .or_else(|| {
            std::env::var_os("SystemDrive")
                .map(|drive| PathBuf::from(format!(r"{}\Users", drive.to_string_lossy())))
        })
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

    /// One folder with a descriptor, and the unit of "the system" a restore is asked of: setting a descriptor reads back as set, but
    /// a plain `Set` loses the auto-inherited flag the way the real store does, unless it is a `Restore`.
    struct One {
        dacl: RefCell<String>,
        sets: RefCell<usize>,
        refuse: bool,
    }

    impl One {
        fn new(dacl: &str) -> One {
            One {
                dacl: RefCell::new(dacl.to_owned()),
                sets: RefCell::new(0),
                refuse: false,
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
    }

    enum Kind {
        Set,
        Restore,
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

            let edit = decide(&seen)?;
            let edit_kind = match &edit {
                Edit::Set(_) => Kind::Set,
                _ => Kind::Restore,
            };

            match edit {
                Edit::Leave => Ok(None),
                Edit::Set(text) | Edit::Restore(text) => {
                    if self.refuse {
                        return Err("access denied".into());
                    }

                    *self.sets.borrow_mut() += 1;

                    // As the real store does: a plain set drops the auto-inherited flag; a restore asks for it again.
                    let stored = if matches!(edit_kind, Kind::Set) {
                        text.replacen("D:PAI", "D:P", 1)
                    } else {
                        text
                    };

                    *self.dacl.borrow_mut() = stored.clone();

                    Ok(Some(stored))
                }
            }
        }

        fn exists(&self, _: &Path) -> bool {
            true
        }
    }

    // What the system writes for a folder like `C:\Users`: protected, no entry for the containers.
    const USERS: &str = "D:PAI(A;;FA;;;SY)(A;OICIIO;GA;;;SY)(A;;FA;;;BA)(A;OICIIO;GA;;;BA)(A;;0x1200a9;;;BU)(A;OICIIO;GXGR;;;BU)(A;;0x1200a9;;;WD)";
    // The same with the entry as the system reads it back (the short name of the trustee).
    const USERS_WITH: &str = "D:PAI(A;;FA;;;SY)(A;OICIIO;GA;;;SY)(A;;FA;;;BA)(A;OICIIO;GA;;;BA)(A;;0x1200a9;;;BU)(A;OICIIO;GXGR;;;BU)(A;;0x1200a9;;;WD)(A;;0x1000a0;;;AC)";

    fn folder() -> PathBuf {
        PathBuf::from(r"C:\Users")
    }

    #[test]
    fn the_entry_is_added_after_the_record_and_is_the_narrowest_one_that_worked() {
        let dir = TestDir::new("winconfine-machine-allow");
        let record = record_path(dir.path());
        let store = One::new(USERS);
        let done = allow(&store, &folder(), &record).unwrap();

        match done {
            Allowed::Added { left } => assert_eq!(left, store.dacl.borrow().clone()),
            other => panic!("{other:?}"),
        }

        // This folder only (no inheritance flags), and exactly SYNCHRONIZE | FILE_READ_ATTRIBUTES | FILE_TRAVERSE for the containers.
        let now = store.dacl.borrow().clone();
        let entry = now.rsplit('(').next().unwrap().trim_end_matches(')');

        assert_eq!(entry, "A;;0x1000a0;;;S-1-15-2-1");
        assert_eq!(dacl::count_naming(&now, &ALL_APPLICATION_PACKAGES), 1);
        assert_eq!(dacl::without_ace(&now, SID).as_deref(), Some(USERS));

        let saved = read_record(&record).unwrap().unwrap();

        assert_eq!(
            (saved.found.as_str(), saved.left.as_deref()),
            (USERS, Some(now.as_str()))
        );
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
    fn a_folder_changed_since_loses_only_our_entry() {
        let dir = TestDir::new("winconfine-machine-edited");
        let record = record_path(dir.path());
        let store = One::new(USERS);

        allow(&store, &folder(), &record).unwrap();

        // An administrator added another entry meanwhile, and one of their own for the same trustee that must stay.
        let edited = format!(
            "{}(A;;FA;;;S-1-5-21-1-2-3-1001)(A;OICI;0x1200a9;;;AC)",
            store.dacl.borrow().clone()
        );

        *store.dacl.borrow_mut() = edited.clone();

        assert_eq!(
            deny(&store, &folder(), &record).unwrap(),
            Denied::EntryRemoved
        );

        let now = store.dacl.borrow().clone();

        assert!(
            now.contains("S-1-5-21-1-2-3-1001") && now.contains("(A;OICI;0x1200a9;;;AC)"),
            "{now}"
        );
        assert!(!now.contains("(A;;0x1000a0;;;AC)"), "{now}");
        assert!(!record.exists());
    }

    #[test]
    fn a_folder_already_back_as_found_or_without_our_entry_has_nothing_to_remove() {
        let dir = TestDir::new("winconfine-machine-gone");
        let record = record_path(dir.path());
        let store = One::new(USERS);

        allow(&store, &folder(), &record).unwrap();

        // Removed by hand: the descriptor is the original again.
        *store.dacl.borrow_mut() = USERS.to_owned();

        assert_eq!(
            deny(&store, &folder(), &record).unwrap(),
            Denied::NothingToRemove
        );
        assert!(!record.exists());

        // Removed by hand and the folder changed after that: there is no entry of ours to take out either.
        allow(&store, &folder(), &record).unwrap();
        *store.dacl.borrow_mut() = format!("{USERS}(A;;FA;;;S-1-5-21-1-2-3-1001)");

        assert_eq!(
            deny(&store, &folder(), &record).unwrap(),
            Denied::NothingToRemove
        );
        assert!(store.dacl.borrow().contains("S-1-5-21-1-2-3-1001"));
    }

    #[test]
    fn a_record_that_lies_cannot_make_the_removal_write_a_descriptor_of_its_own() {
        let dir = TestDir::new("winconfine-machine-forged");
        let record = record_path(dir.path());
        let store = One::new(USERS);

        allow(&store, &folder(), &record).unwrap();

        // A file written by someone else: `found` is a descriptor that gives Everyone full control.
        let forged = Record {
            version: VERSION,
            folder: r"C:\Users".into(),
            found: "D:P(A;OICI;FA;;;WD)".into(),
            left: None,
        };

        write_record(&record, &forged).unwrap();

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
                left: None,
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
    fn a_removal_puts_the_auto_inherited_flag_back_when_the_folder_lost_it() {
        let dir = TestDir::new("winconfine-machine-flag");
        let record = record_path(dir.path());
        let store = One::new(USERS);

        allow(&store, &folder(), &record).unwrap();

        // The grant itself keeps the list's flags (only the one entry is new).
        assert!(
            store.dacl.borrow().starts_with("D:PAI("),
            "{}",
            store.dacl.borrow()
        );

        // A grant made by an older build, or by hand, with a plain set: the flag is gone from the folder.
        let lost = store.dacl.borrow().replacen("D:PAI", "D:P", 1);

        *store.dacl.borrow_mut() = lost;

        assert_eq!(deny(&store, &folder(), &record).unwrap(), Denied::Restored);
        assert_eq!(store.dacl.borrow().as_str(), USERS);
        assert!(!record.exists());
    }

    #[test]
    fn what_is_taken_out_when_the_folder_changed_keeps_the_header_the_folder_has() {
        let dir = TestDir::new("winconfine-machine-header");
        let record = record_path(dir.path());
        let store = One::new(USERS);

        allow(&store, &folder(), &record).unwrap();

        let edited = format!("{}(A;;FA;;;S-1-5-21-1-2-3-1001)", store.dacl.borrow());

        *store.dacl.borrow_mut() = edited;

        assert_eq!(
            deny(&store, &folder(), &record).unwrap(),
            Denied::EntryRemoved
        );
        assert!(
            store.dacl.borrow().starts_with("D:PAI("),
            "{}",
            store.dacl.borrow()
        );
    }

    #[test]
    fn a_crash_between_the_change_and_the_note_still_restores() {
        let dir = TestDir::new("winconfine-machine-crash");
        let record = record_path(dir.path());
        let store = One::new(USERS);

        allow(&store, &folder(), &record).unwrap();

        // The note after the change never reached the disk.
        let mut saved = read_record(&record).unwrap().unwrap();

        saved.left = None;
        write_record(&record, &saved).unwrap();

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

        match allow(&Disk, &folder, &record).unwrap() {
            Allowed::Added { left } => {
                assert!(
                    dacl::names(&left, "AC") || dacl::names(&left, SID),
                    "{left}"
                );
                assert!(left.contains("0x1000a0"), "{left}");
            }
            other => panic!("{other:?}"),
        }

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
            left: Some(USERS_WITH.into()),
        };

        write_record(&path, &record).unwrap();

        assert_eq!(read_record(&path).unwrap().unwrap(), record);
        assert_eq!(read_record(&dir.path().join("none.json")).unwrap(), None);
        assert!(MANUAL_REMOVAL.contains("S-1-15-2-1") && MANUAL_REMOVAL.contains("/remove"));
        assert!(is_in_place(&One::new(USERS_WITH), &folder()));
        assert!(!is_in_place(&One::new(USERS), &folder()));
    }
}
