//! The second machine-wide entry an administrator may add (an opt-in for managed machines, never part of a session): `ALL APPLICATION
//! PACKAGES` gets [`RIGHTS`] on the `NUL` device (`\Device\Null`). Without it **no** AppContainer can open `NUL` (measured on Windows 10
//! and 11: the device's list names Everyone, the system, the administrators and RESTRICTED, and no package SID), so `cmd`'s `> nul`, a
//! `Command::output()` of any child (std opens `NUL` for the child's stdin) and `git` (which opens `/dev/null`) all fail inside the
//! Tier B container. With it they work; `docs/agents/windows-confinement-measurements.md`, "The NUL step", has the numbers.
//!
//! **The device is a kernel object, recreated at every start**, so the entry is lost at a restart. By default the command makes the entry
//! and its record and nothing else, and says so: whoever manages the computer re-applies it at start (a startup script that runs
//! `windows-allow-nul`, or `windows-allow-nul --reapply`). With `--persist` the command also copies this program into the record's folder
//! and registers a boot task that runs `--reapply` (`nul_cli.rs`); that part is **off by default** because an unsigned program that
//! registers a boot task as the system was reported as persistence malware by an endpoint product (measured, see the docs).
//!
//! Everything here runs on a [`Device`], [`Tasks`] and [`Program`], so the tests run on every platform with fakes; `nul_cli.rs` is the
//! Windows arm (elevation, the machine's folders, `schtasks.exe`, the copy, the three subcommands).
//!
//! What it grants: `0x1201bf` and not a bit more, which is what Everyone has on the device: read and write data (and append), attributes,
//! extended attributes, execute (`FILE_EXECUTE`, 0x20, which a device that is not a program makes no use of), `READ_CONTROL` and
//! `SYNCHRONIZE`; no `WRITE_DAC`, no `WRITE_OWNER`, no `DELETE`, no generic bit. The device discards what is written and reads as an
//! empty file. It widens which processes can open it (every AppContainer of the computer), which is why it is an administrator's call.
//!
//! The record is **never trusted for what it writes**: a removal takes out the one entry this program writes and says the list is "as
//! found" only when what is left reads as the record's text; it never writes the record's text. Only the discretionary list is read and
//! set (`DACL_SECURITY_INFORMATION`): the full descriptor also has a label (`S:AI(ML;;NW;;;LW)`) that these text helpers would take for
//! an entry, so a text that has any part but `D:` is refused.
//!
//! **The order of a removal** is the task, the entry, the record, the copy of the program: once the task is gone nothing puts the entry
//! back, and the copy is last because nothing runs it without the task. A removal that stops in between is finished by running it again.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::dacl;
use super::jsonfile::{self, read_versioned, Versioned, Words};
pub use super::machine::Denied;
use super::machine::SID;
use super::reach::ALL_APPLICATION_PACKAGES;

/// The rights of the entry: what Everyone has on the device. Measured: the Tier B shape opens `NUL` with it.
pub const RIGHTS: u32 = 0x0012_01bf;

/// The name of the record in the machine's program data folder.
pub const RECORD_FILE: &str = "nul-access.json";

/// The scheduled task that puts the entry back at every start (with `--persist`), and the copy of this program it runs (in the
/// record's folder: the task runs as the system, so the program must be in a folder only administrators can write).
pub const TASK_NAME: &str = "Neore NUL access";
pub const PROGRAM_FILE: &str = "neore-host-nul.exe";

/// What the task runs: the one argument of `windows-allow-nul` that re-applies the entry from the record.
pub const REAPPLY: &str = "--reapply";

/// How the entry goes by hand, for a machine where this program cannot: the entry itself goes at the next restart, and a task (if there
/// is one) would put it back, so it is deleted first.
pub const MANUAL_REMOVAL: &str = r#"delete the task if there is one (schtasks /Delete /TN "Neore NUL access" /F), then restart the computer: the entry is lost at every restart"#;

const VERSION: u32 = 1;

const CHANGED: &str = "the NUL device's permissions changed while they were being read";

const WORDS: Words = Words {
    cannot_read: "the record of the NUL entry cannot be read",
    unreadable: "the record of the NUL entry is not one this program wrote",
    unknown_format: "the record of the NUL entry has a format this build does not know",
};

const RECORD_WHAT: &str = "the record of the NUL entry";

/// What was on the device before the entry was added.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct Record {
    pub version: u32,
    /// The device's discretionary list as the system gave it before the change, read raw.
    pub found: String,
}

impl Versioned for Record {
    fn version(&self) -> u32 {
        self.version
    }
}

/// The `NUL` device's discretionary list, and the one write that changes it.
pub trait Device {
    /// The list as text, `D:` and its entries and **nothing else**.
    fn dacl(&self) -> Result<String, String>;

    /// Sets the list to `text` **if the device still holds `expected`** (a device that changed in between is an error, not a write), and
    /// returns what it reads back as.
    fn replace(&self, expected: &str, text: &str) -> Result<String, String>;
}

/// The scheduled task that re-applies the entry at start.
pub trait Tasks {
    /// The task's XML as the system holds it; `None` when there is no such task.
    fn xml(&self) -> Result<Option<String>, String>;

    /// Makes the task for `program`. A task of that name that exists is an **error, not replaced**.
    fn create(&self, program: &Path) -> Result<(), String>;

    fn delete(&self) -> Result<(), String>;
}

/// The copy of this program that the task runs.
pub trait Program {
    /// Puts a copy of this program at `target`; whether it wrote (`false`: the same bytes were there).
    fn install(&self, target: &Path) -> Result<bool, String>;

    /// Removes the copy; whether there was one.
    fn remove(&self, target: &Path) -> Result<bool, String>;
}

/// What [`allow`] did.
#[derive(Debug, PartialEq, Eq)]
pub enum Allowed {
    /// The entry was added (and the record written first).
    Added,
    /// An entry that gives the same rights is there already, and this program's record is too.
    AlreadyThere,
    /// An entry that gives the same rights is there, made by hand (or its record was lost): nothing was changed and no record was made.
    Foreign,
}

/// What [`reapply`] did.
#[derive(Debug, PartialEq, Eq)]
pub enum Reapplied {
    Added,
    AlreadyThere,
}

/// The list, after the checks that make the text helpers safe on it.
fn list(device: &dyn Device) -> Result<String, String> {
    let text = device.dacl()?;

    check_list(&text)?;

    Ok(text)
}

/// Only a discretionary list: a text that also carries an owner, a group or a system list would be edited as if its label were an entry.
fn check_list(text: &str) -> Result<(), String> {
    let plain = text.starts_with("D:")
        && !text.contains("S:")
        && !text.contains("O:")
        && !text.contains("G:")
        && dacl::split(text).is_some();

    if plain {
        Ok(())
    } else {
        Err(
            "the NUL device's permissions are not a plain list of entries, so nothing was changed"
                .into(),
        )
    }
}

/// Whether some entry gives `ALL APPLICATION PACKAGES` the rights of [`RIGHTS`] (ours or not); `None` for a list that cannot be judged.
pub fn gives_rights(list: &str) -> Option<bool> {
    dacl::allows(list, &ALL_APPLICATION_PACKAGES, RIGHTS)
}

/// Whether the device has such an entry, as a cheap read that needs no administrator (Everyone may read the device's permissions):
/// what the app may count on. A device that cannot be read is not a yes.
pub fn in_place(device: &dyn Device) -> bool {
    list(device).is_ok_and(|text| gives_rights(&text) == Some(true))
}

/// [`in_place`] on this computer's own device.
#[cfg(windows)]
pub fn device_has_entry() -> bool {
    in_place(&super::win::NulDevice)
}

/// `current` without our entry, if it has exactly one of ours.
fn without_entry(current: &str) -> Option<String> {
    dacl::without_exact(current, &ALL_APPLICATION_PACKAGES, RIGHTS)
}

pub fn read_record(path: &Path) -> Result<Option<Record>, String> {
    read_versioned(path, VERSION, &WORDS)
}

fn write_record(path: &Path, record: &Record) -> Result<(), String> {
    jsonfile::write_versioned(path, record, RECORD_WHAT)
}

fn remove_record(path: &Path) -> Result<(), String> {
    jsonfile::remove(path, RECORD_WHAT)
}

/// The record's path in a program data folder.
pub fn record_path(data_folder: &Path) -> PathBuf {
    data_folder.join(RECORD_FILE)
}

/// Adds the one entry after writing down what the device holds. An entry that gives the rights already is left alone (no new record:
/// it is not ours to take out unless a record of ours says so). Nothing is changed unless the record is on disk first.
pub fn allow(device: &dyn Device, record_path: &Path) -> Result<Allowed, String> {
    let found = list(device)?;

    if gives_rights(&found) == Some(true) {
        return Ok(if read_record(record_path)?.is_some() {
            Allowed::AlreadyThere
        } else {
            Allowed::Foreign
        });
    }

    let wanted = dacl::with_ace(&found, SID, RIGHTS, false).ok_or_else(|| {
        "the NUL device's permissions have no list of entries to add to".to_owned()
    })?;

    write_record(
        record_path,
        &Record {
            version: VERSION,
            found: found.clone(),
        },
    )?;

    match device.replace(&found, &wanted) {
        Ok(_) => Ok(Allowed::Added),
        Err(error) => {
            // Said only when it was looked at: a write that failed may still have changed the device (the call may have gone through
            // before it said otherwise), and the record is what lets the removal find out.
            if device.dacl().is_ok_and(|now| now == found) {
                let _ = remove_record(record_path);

                Err(format!(
                    "{error} (the NUL device's permissions were left as they were)"
                ))
            } else {
                Err(format!(
                    "{error} (the NUL device's permissions may have changed, and could not be read back to see: the record is kept, run neore-host windows-deny-nul to look and undo)"
                ))
            }
        }
    }
}

/// What the task does at every start: puts the entry back **only if this program's own record is there and is valid**, so a computer
/// where the step was undone does nothing. It never writes the record, and never writes any text but the one entry added to what the
/// device holds now.
pub fn reapply(device: &dyn Device, record_path: &Path) -> Result<Reapplied, String> {
    if read_record(record_path)?.is_none() {
        return Err("there is no record of the NUL entry, so nothing was added (neore-host windows-deny-nul takes out a task that is left)".into());
    }

    let now = list(device)?;

    if gives_rights(&now) == Some(true) {
        return Ok(Reapplied::AlreadyThere);
    }

    let wanted = dacl::with_ace(&now, SID, RIGHTS, false).ok_or_else(|| {
        "the NUL device's permissions have no list of entries to add to".to_owned()
    })?;

    device.replace(&now, &wanted)?;

    Ok(Reapplied::Added)
}

/// Takes our entry out again. The record says what the device held before; it is used only to say whether what is left is that, never as
/// text to write. A restart already took the entry out: that is not an error, and the record goes all the same.
pub fn deny(device: &dyn Device, record_path: &Path) -> Result<Denied, String> {
    let Some(record) = read_record(record_path)? else {
        return Ok(Denied::NoRecord {
            foreign_entry: gives_rights(&list(device)?) == Some(true),
        });
    };
    let current = list(device)?;

    if current == record.found {
        remove_record(record_path)?;

        return Ok(Denied::NothingToRemove);
    }

    let Some(without) = without_entry(&current) else {
        // Not there (taken out by hand, or by a restart) and the rest is not what was found: nothing of ours to take out.
        remove_record(record_path)?;

        return Ok(Denied::NothingToRemove);
    };
    let now = device.replace(&current, &without)?;

    if now != without {
        return Err(format!(
            "{CHANGED}: the entry was taken out, but the list reads back differently than it was written (the record is kept)"
        ));
    }

    remove_record(record_path)?;

    Ok(if now == record.found {
        Denied::Restored
    } else {
        Denied::EntryRemoved
    })
}

// ─── With the task and the copy of the program (`--persist`) ─────────────────────────────────────────────────────────────

/// What [`allow_with`] did besides the entry.
#[derive(Debug, PartialEq, Eq)]
pub struct Allowance {
    pub entry: Allowed,
    /// `--persist` was asked for and done: whether the copy was written (it was missing or different) and whether the task was made.
    pub persisted: Option<Persisted>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Persisted {
    pub copied: bool,
    pub task_made: bool,
}

/// The entry, and with `persist` the copy of the program and the task. Order: record, entry, copy, task; **any failure after the entry
/// was added by this run takes it out again** (and the copy and the task this run made), so a computer is never left with an entry that
/// nothing explains. An entry made by hand ([`Allowed::Foreign`]) is left alone and no task is made for it.
pub fn allow_with(
    device: &dyn Device,
    tasks: &dyn Tasks,
    program_files: &dyn Program,
    record: &Path,
    program: &Path,
    persist: bool,
) -> Result<Allowance, String> {
    let entry = allow(device, record)?;

    if !persist || entry == Allowed::Foreign {
        return Ok(Allowance {
            entry,
            persisted: None,
        });
    }

    match persist_with(tasks, program_files, program) {
        Ok(persisted) => Ok(Allowance {
            entry,
            persisted: Some(persisted),
        }),
        Err(error) => {
            let undone = if entry == Allowed::Added {
                let _ = program_files.remove(program);

                match deny(device, record) {
                    Ok(_) => "; the entry this run added was taken out again".to_owned(),
                    Err(second) => format!("; the entry this run added could not be taken out again ({second}), run neore-host windows-deny-nul"),
                }
            } else {
                String::new()
            };

            Err(format!("{error}{undone}"))
        }
    }
}

fn persist_with(
    tasks: &dyn Tasks,
    program_files: &dyn Program,
    program: &Path,
) -> Result<Persisted, String> {
    let copied = program_files.install(program)?;
    let task_made = ensure_task(tasks, program)?;

    Ok(Persisted { copied, task_made })
}

/// Makes the task, or leaves the one there if it is ours. Returns whether it made one. A task of this name that this program did not make
/// (another program, another trigger) is **refused, not replaced**, and one that was made and does not read back as written is deleted
/// again.
fn ensure_task(tasks: &dyn Tasks, program: &Path) -> Result<bool, String> {
    if let Some(xml) = tasks.xml()? {
        return if task_is_ours(&xml, program) {
            Ok(false)
        } else {
            Err(format!(
                "a task named \"{TASK_NAME}\" exists that does not run {} at start as the system, so it was not replaced (delete it with: schtasks /Delete /TN \"{TASK_NAME}\" /F)",
                program.display()
            ))
        };
    }

    tasks.create(program)?;

    match tasks.xml() {
        Ok(Some(xml)) if task_is_ours(&xml, program) => Ok(true),
        other => {
            let _ = tasks.delete();

            Err(match other {
                Err(error) => error,
                _ => format!("the task \"{TASK_NAME}\" was made but does not read back as written, so it was deleted again"),
            })
        }
    }
}

/// What a removal did to the task.
#[derive(Debug, PartialEq, Eq)]
pub enum TaskOutcome {
    Deleted,
    Absent,
    /// A task of that name that this program did not make: left.
    NotOurs,
}

/// What [`deny_with`] did.
#[derive(Debug, PartialEq, Eq)]
pub struct Removal {
    pub task: TaskOutcome,
    pub entry: Denied,
    /// Whether there was a copy of the program (and it is gone), or why it could not be removed.
    pub copy: Result<bool, String>,
}

/// Takes the task, the entry (and with it the record) and the copy of the program out, in that order. A task of ours that has no
/// record (the record was lost, or an allow stopped between its steps) can only fail at every start, so it goes too; with no record
/// **nothing on the device is touched**, and a copy left over is removed all the same. A task of another name or program stays.
pub fn deny_with(
    device: &dyn Device,
    tasks: &dyn Tasks,
    program_files: &dyn Program,
    record: &Path,
    program: &Path,
) -> Result<Removal, String> {
    let task = match tasks.xml()? {
        None => TaskOutcome::Absent,
        Some(xml) if task_is_ours(&xml, program) => {
            tasks.delete()?;

            TaskOutcome::Deleted
        }
        Some(_) => TaskOutcome::NotOurs,
    };
    let entry = deny(device, record)?;
    let copy = program_files.remove(program);

    Ok(Removal { task, entry, copy })
}

/// The scheduled task as the system's task XML: at every start, as the system (`S-1-5-18`, by SID so no language matters), highest
/// privileges, **no battery condition** (a task made with `/TR` would not start on battery), one minute at most, running `program` with
/// `windows-allow-nul` and [`REAPPLY`].
pub fn task_xml(program: &Path) -> String {
    format!(
        r#"<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Puts back, at every start, the access to the NUL device that an administrator gave to confined processes with neore-host windows-allow-nul --persist. Remove it with neore-host windows-deny-nul.</Description>
  </RegistrationInfo>
  <Triggers>
    <BootTrigger>
      <Enabled>true</Enabled>
    </BootTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>S-1-5-18</UserId>
      <RunLevel>HighestAvailable</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <ExecutionTimeLimit>PT1M</ExecutionTimeLimit>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>{}</Command>
      <Arguments>windows-allow-nul {REAPPLY}</Arguments>
    </Exec>
  </Actions>
</Task>
"#,
        xml_escape(&program.to_string_lossy())
    )
}

fn xml_escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

/// Whether the XML the system gives back for a task (`schtasks /Query /XML`) is the one [`task_xml`] writes for `program`: it runs
/// exactly that program with exactly the re-apply arguments, as the system, at start. Compared on the parts that matter, since the
/// system rewrites the file's layout.
pub fn task_is_ours(xml: &str, program: &Path) -> bool {
    let command = format!(
        "<Command>{}</Command>",
        xml_escape(&program.to_string_lossy())
    );
    let arguments = format!("<Arguments>windows-allow-nul {REAPPLY}</Arguments>");

    // The system writes an empty trigger as `<BootTrigger />` and drops every setting that holds its default (measured, Windows 10).
    xml.contains(&command)
        && xml.contains(&arguments)
        && ["<BootTrigger>", "<BootTrigger />", "<BootTrigger/>"]
            .iter()
            .any(|trigger| xml.contains(trigger))
        && xml.contains("<UserId>S-1-5-18</UserId>")
        && xml.contains("<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>")
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;
    use std::collections::HashSet;
    use std::rc::Rc;

    use super::*;
    use crate::test_dir::TestDir;

    // What the system writes for the device (the discretionary list only: the full descriptor also has an owner, a group and a label).
    const NUL: &str = "D:(A;;0x1201bf;;;WD)(A;;FA;;;SY)(A;;FA;;;BA)(A;;0x1200a9;;;RC)";
    // The same with the entry as the system reads it back (the short name of the trustee).
    const NUL_WITH: &str =
        "D:(A;;0x1201bf;;;WD)(A;;FA;;;SY)(A;;FA;;;BA)(A;;0x1200a9;;;RC)(A;;0x1201bf;;;AC)";
    // What the system writes for the full descriptor (the label is a system entry): never handed to the list helpers.
    const FULL: &str =
        "O:BAG:SYD:(A;;0x1201bf;;;WD)(A;;FA;;;SY)(A;;FA;;;BA)(A;;0x1200a9;;;RC)S:AI(ML;;NW;;;LW)";

    const SYSTEMS_XML: &str = r#"<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Puts back the access.</Description>
    <URI>\Neore NUL access</URI>
  </RegistrationInfo>
  <Principals>
    <Principal id="Author">
      <UserId>S-1-5-18</UserId>
      <RunLevel>HighestAvailable</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT1M</ExecutionTimeLimit>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <StartWhenAvailable>true</StartWhenAvailable>
  </Settings>
  <Triggers>
    <BootTrigger />
  </Triggers>
  <Actions Context="Author">
    <Exec>
      <Command>C:\ProgramData\Neore\neore-host-nul.exe</Command>
      <Arguments>windows-allow-nul --reapply</Arguments>
    </Exec>
  </Actions>
</Task>
"#;

    type Log = Rc<RefCell<Vec<&'static str>>>;

    struct Fake {
        list: RefCell<String>,
        sets: RefCell<usize>,
        refuse: bool,
        /// The write goes through and then reports a failure (what a call that was cut short looks like).
        fail_after_writing: bool,
        log: Log,
    }

    impl Fake {
        fn new(list: &str) -> Fake {
            Fake {
                list: RefCell::new(list.to_owned()),
                sets: RefCell::new(0),
                refuse: false,
                fail_after_writing: false,
                log: Log::default(),
            }
        }

        fn logged(list: &str, log: &Log) -> Fake {
            Fake {
                log: log.clone(),
                ..Fake::new(list)
            }
        }

        fn now(&self) -> String {
            self.list.borrow().clone()
        }
    }

    impl Device for Fake {
        fn dacl(&self) -> Result<String, String> {
            Ok(self.now())
        }

        fn replace(&self, expected: &str, text: &str) -> Result<String, String> {
            if self.refuse {
                return Err("access denied".into());
            }

            if self.now() != expected {
                return Err(CHANGED.into());
            }

            self.log.borrow_mut().push("entry");
            *self.sets.borrow_mut() += 1;
            *self.list.borrow_mut() = text.to_owned();

            if self.fail_after_writing {
                return Err("the call was cut short".into());
            }

            Ok(self.now())
        }
    }

    #[derive(Default)]
    struct FakeTasks {
        xml: RefCell<Option<String>>,
        log: Log,
        fail_create: bool,
        /// A task that does not read back as written.
        wrong_xml: bool,
    }

    impl Tasks for FakeTasks {
        fn xml(&self) -> Result<Option<String>, String> {
            Ok(self.xml.borrow().clone())
        }

        fn create(&self, program: &Path) -> Result<(), String> {
            if self.fail_create {
                return Err("schtasks refused".into());
            }

            if self.xml.borrow().is_some() {
                return Err("a task of that name exists".into());
            }

            *self.xml.borrow_mut() = Some(if self.wrong_xml {
                task_xml(Path::new(r"C:\elsewhere.exe"))
            } else {
                task_xml(program)
            });

            Ok(())
        }

        fn delete(&self) -> Result<(), String> {
            self.log.borrow_mut().push("task");
            *self.xml.borrow_mut() = None;

            Ok(())
        }
    }

    #[derive(Default)]
    struct FakeProgram {
        there: RefCell<HashSet<PathBuf>>,
        log: Log,
    }

    impl Program for FakeProgram {
        fn install(&self, target: &Path) -> Result<bool, String> {
            Ok(self.there.borrow_mut().insert(target.to_owned()))
        }

        fn remove(&self, target: &Path) -> Result<bool, String> {
            self.log.borrow_mut().push("copy");

            Ok(self.there.borrow_mut().remove(target))
        }
    }

    fn program() -> PathBuf {
        PathBuf::from(r"C:\ProgramData\Neore\neore-host-nul.exe")
    }

    #[test]
    fn the_entry_is_added_once_after_the_record_and_is_exactly_the_rights_everyone_has() {
        let dir = TestDir::new("winconfine-nul-allow");
        let record = record_path(dir.path());
        let device = Fake::new(NUL);

        assert_eq!(allow(&device, &record).unwrap(), Allowed::Added);
        assert_eq!(device.now(), NUL_WITH.replace("AC", "S-1-15-2-1"));

        // This one entry, no flags, exactly 0x1201bf, and not WRITE_DAC (0x40000), WRITE_OWNER (0x80000), DELETE (0x10000) or any
        // generic bit.
        let entry = device.now();
        let entry = entry
            .rsplit('(')
            .next()
            .unwrap()
            .trim_end_matches(')')
            .to_owned();

        assert_eq!(entry, "A;;0x1201bf;;;S-1-15-2-1");
        assert_eq!(
            RIGHTS & (0x0004_0000 | 0x0008_0000 | 0x0001_0000 | 0xf000_0000),
            0
        );
        assert_eq!(read_record(&record).unwrap().unwrap().found, NUL);
        assert_eq!(*device.sets.borrow(), 1);
    }

    #[test]
    fn allowing_twice_changes_nothing_and_does_not_overwrite_the_record() {
        let dir = TestDir::new("winconfine-nul-twice");
        let record = record_path(dir.path());
        let device = Fake::new(NUL);

        allow(&device, &record).unwrap();

        let (once, sets) = (device.now(), *device.sets.borrow());

        assert_eq!(allow(&device, &record).unwrap(), Allowed::AlreadyThere);
        assert_eq!((device.now(), *device.sets.borrow()), (once, sets));
        assert_eq!(read_record(&record).unwrap().unwrap().found, NUL);
    }

    #[test]
    fn an_entry_made_by_hand_is_left_alone_with_no_record_and_the_removal_will_not_touch_it() {
        let dir = TestDir::new("winconfine-nul-foreign");
        let record = record_path(dir.path());

        for existing in [NUL_WITH, "D:(A;;FA;;;SY)(A;;FA;;;AC)"] {
            let device = Fake::new(existing);

            assert_eq!(allow(&device, &record).unwrap(), Allowed::Foreign);
            assert_eq!(*device.sets.borrow(), 0);
            assert!(read_record(&record).unwrap().is_none());
            assert_eq!(
                deny(&device, &record).unwrap(),
                Denied::NoRecord {
                    foreign_entry: true
                }
            );
            assert_eq!(device.now(), existing);
        }
    }

    #[test]
    fn the_removal_restores_the_list_and_a_second_removal_changes_nothing() {
        let dir = TestDir::new("winconfine-nul-deny");
        let record = record_path(dir.path());
        let device = Fake::new(NUL);

        allow(&device, &record).unwrap();

        assert_eq!(deny(&device, &record).unwrap(), Denied::Restored);
        assert_eq!(device.now(), NUL);
        assert!(!record.exists());

        let sets = *device.sets.borrow();

        assert_eq!(
            deny(&device, &record).unwrap(),
            Denied::NoRecord {
                foreign_entry: false
            }
        );
        assert_eq!(*device.sets.borrow(), sets);
    }

    #[test]
    fn a_device_changed_since_loses_only_our_entry_and_keeps_every_other() {
        let dir = TestDir::new("winconfine-nul-edited");
        let record = record_path(dir.path());
        let device = Fake::new(NUL);

        allow(&device, &record).unwrap();

        // An administrator added an entry of their own meanwhile, and a broader one for the same trustee that must stay.
        let edited = format!("{}(A;;FA;;;S-1-5-21-1-2-3-1001)(A;;FA;;;AC)", device.now());

        *device.list.borrow_mut() = edited;

        assert_eq!(deny(&device, &record).unwrap(), Denied::EntryRemoved);

        let now = device.now();

        assert!(
            now.contains("S-1-5-21-1-2-3-1001") && now.contains("(A;;FA;;;AC)"),
            "{now}"
        );
        assert!(!now.contains("0x1201bf;;;S-1-15-2-1"), "{now}");
        assert!(now.starts_with("D:(A;;0x1201bf;;;WD)(A;;FA;;;SY)"), "{now}");
        assert!(!record.exists());
    }

    #[test]
    fn after_a_restart_the_entry_is_gone_and_the_removal_still_clears_the_record() {
        let dir = TestDir::new("winconfine-nul-restart");
        let record = record_path(dir.path());
        let device = Fake::new(NUL);

        allow(&device, &record).unwrap();
        // A restart: the kernel makes the device again with the default list.
        *device.list.borrow_mut() = NUL.to_owned();

        let sets = *device.sets.borrow();

        assert_eq!(deny(&device, &record).unwrap(), Denied::NothingToRemove);
        assert_eq!(
            (device.now(), *device.sets.borrow()),
            (NUL.to_owned(), sets)
        );
        assert!(!record.exists());
    }

    #[test]
    fn a_record_that_lies_cannot_make_the_removal_write_a_list_of_its_own() {
        let dir = TestDir::new("winconfine-nul-forged");
        let record = record_path(dir.path());
        let device = Fake::new(NUL);

        allow(&device, &record).unwrap();
        write_record(
            &record,
            &Record {
                version: VERSION,
                found: "D:(A;;FA;;;WD)".into(),
            },
        )
        .unwrap();

        assert_eq!(deny(&device, &record).unwrap(), Denied::EntryRemoved);
        assert_eq!(device.now(), NUL);

        std::fs::write(&record, b"not json").unwrap();

        assert!(deny(&device, &record)
            .unwrap_err()
            .contains("not one this program wrote"));
        assert_eq!(device.now(), NUL);
    }

    #[test]
    fn the_task_puts_the_entry_back_only_with_a_record_and_changes_only_the_one_entry() {
        let dir = TestDir::new("winconfine-nul-reapply");
        let record = record_path(dir.path());
        let device = Fake::new(NUL);

        // No record: nothing is added and the task's run ends in an error that says why.
        let refused = reapply(&device, &record).unwrap_err();

        assert!(refused.contains("no record"), "{refused}");
        assert_eq!(device.now(), NUL);
        assert_eq!(*device.sets.borrow(), 0);

        allow(&device, &record).unwrap();
        *device.list.borrow_mut() = format!("{NUL}(A;;FA;;;S-1-5-21-1-2-3-1001)");

        // After a restart that left another entry: ours is added to what is there, and the record is as it was.
        assert_eq!(reapply(&device, &record).unwrap(), Reapplied::Added);
        assert!(device.now().contains("S-1-5-21-1-2-3-1001"));
        assert!(device.now().ends_with("(A;;0x1201bf;;;S-1-15-2-1)"));
        assert_eq!(read_record(&record).unwrap().unwrap().found, NUL);
        assert_eq!(reapply(&device, &record).unwrap(), Reapplied::AlreadyThere);

        std::fs::write(&record, b"{\"version\":99}").unwrap();

        *device.list.borrow_mut() = NUL.to_owned();

        assert!(reapply(&device, &record).is_err());
        assert_eq!(device.now(), NUL);
    }

    #[test]
    fn a_device_the_system_refuses_leaves_no_record_and_no_change() {
        let dir = TestDir::new("winconfine-nul-refused");
        let record = record_path(dir.path());
        let mut device = Fake::new(NUL);

        device.refuse = true;

        assert!(allow(&device, &record)
            .unwrap_err()
            .contains("left as they were"));
        assert_eq!(device.now(), NUL);
        assert!(!record.exists());
    }

    #[test]
    fn a_write_that_failed_after_changing_the_device_does_not_say_it_was_left_as_it_was() {
        let dir = TestDir::new("winconfine-nul-cut");
        let record = record_path(dir.path());
        let mut device = Fake::new(NUL);

        device.fail_after_writing = true;

        let error = allow(&device, &record).unwrap_err();

        // The device did change: the text must not say otherwise, the record must stay, and the removal then finds the entry.
        assert!(!error.contains("left as they were"), "{error}");
        assert!(error.contains("windows-deny-nul"), "{error}");
        assert!(record.exists());

        device.fail_after_writing = false;

        assert_eq!(deny(&device, &record).unwrap(), Denied::Restored);
        assert_eq!(device.now(), NUL);
    }

    #[test]
    fn a_text_with_an_owner_a_group_or_a_label_is_refused_and_never_edited() {
        let dir = TestDir::new("winconfine-nul-full");
        let record = record_path(dir.path());

        // The helpers would read `S:AI(ML;;NW;;;LW)` as one more entry of the list and drop the `S:AI`.
        for text in [
            FULL,
            "D:(A;;FA;;;SY)S:AI(ML;;NW;;;LW)",
            "O:BAD:(A;;FA;;;SY)",
            "(A;;FA;;;SY)",
            "D:",
        ] {
            let device = Fake::new(text);

            assert!(allow(&device, &record).is_err(), "{text}");
            assert_eq!(*device.sets.borrow(), 0);
            assert!(!record.exists());
            assert!(!in_place(&device));
        }
    }

    #[test]
    fn with_a_valid_record_the_reapply_and_the_removal_refuse_a_text_that_is_not_a_plain_list() {
        let dir = TestDir::new("winconfine-nul-full-record");
        let record = record_path(dir.path());
        let device = Fake::new(NUL);

        // A valid record first, so the refusal below is the list's and not the missing record's.
        allow(&device, &record).unwrap();

        for text in [
            FULL,
            "D:(A;;FA;;;SY)S:AI(ML;;NW;;;LW)",
            "O:BAD:(A;;FA;;;SY)",
        ] {
            *device.list.borrow_mut() = text.to_owned();

            let sets = *device.sets.borrow();

            for error in [
                reapply(&device, &record).unwrap_err(),
                deny(&device, &record).unwrap_err(),
            ] {
                assert!(error.contains("not a plain list"), "{text}: {error}");
            }

            assert_eq!(
                (device.now(), *device.sets.borrow()),
                (text.to_owned(), sets)
            );
            assert!(record.exists(), "the record must stay: {text}");
        }
    }

    #[test]
    fn the_entry_is_seen_in_place_by_its_short_or_long_name_and_not_when_it_gives_less() {
        assert!(in_place(&Fake::new(NUL_WITH)));
        assert!(in_place(&Fake::new("D:(A;;0x1201bf;;;S-1-15-2-1)")));
        assert!(in_place(&Fake::new("D:(A;;FA;;;AC)")));
        assert!(!in_place(&Fake::new(NUL)));
        // Less than the rights: read control and synchronize only.
        assert!(!in_place(&Fake::new("D:(A;;0x120000;;;AC)")));
        // Only for children, not the device itself.
        assert!(!in_place(&Fake::new("D:(A;IO;0x1201bf;;;AC)")));
    }

    #[test]
    fn the_task_runs_the_pinned_copy_as_the_system_at_start_and_the_read_back_is_checked_on_those_parts(
    ) {
        let program = Path::new(r"C:\ProgramData\Neore\neore-host-nul.exe");
        let xml = task_xml(program);

        for part in [
            "<BootTrigger>",
            "<UserId>S-1-5-18</UserId>",
            "<RunLevel>HighestAvailable</RunLevel>",
            "<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
            "<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
            r"<Command>C:\ProgramData\Neore\neore-host-nul.exe</Command>",
            "<Arguments>windows-allow-nul --reapply</Arguments>",
        ] {
            assert!(xml.contains(part), "{part}");
        }

        assert!(task_is_ours(&xml, program));
        // What the system gives back for it (Windows 10 19045: `schtasks /Query /XML`): its own layout, defaults dropped, an empty trigger.
        assert!(task_is_ours(SYSTEMS_XML, program));
        assert!(!task_is_ours(
            &SYSTEMS_XML.replace("<BootTrigger />", "<LogonTrigger />"),
            program
        ));
        assert!(!task_is_ours(
            &SYSTEMS_XML.replace(
                "<DisallowStartIfOnBatteries>false",
                "<DisallowStartIfOnBatteries>true"
            ),
            program
        ));
        assert!(!task_is_ours(&xml, Path::new(r"C:\Users\x\neore-host.exe")));
        assert!(!task_is_ours(&xml.replace("--reapply", "--other"), program));
        assert!(!task_is_ours(
            &xml.replace("S-1-5-18", "S-1-5-32-545"),
            program
        ));
        // A path with markup characters is escaped, not interpreted.
        assert!(task_xml(Path::new(r"C:\a&b\<x>.exe")).contains(r"C:\a&amp;b\&lt;x&gt;.exe"));
    }

    // ─── The orchestration, on fakes: the rollback, the order and the refusals ───────────────────────────────────────────

    #[test]
    fn by_default_only_the_entry_and_its_record_are_made() {
        let dir = TestDir::new("winconfine-nul-default");
        let record = record_path(dir.path());
        let (device, tasks, files) = (Fake::new(NUL), FakeTasks::default(), FakeProgram::default());

        let done = allow_with(&device, &tasks, &files, &record, &program(), false).unwrap();

        assert_eq!(
            done,
            Allowance {
                entry: Allowed::Added,
                persisted: None
            }
        );
        assert!(tasks.xml.borrow().is_none() && files.there.borrow().is_empty());
        assert!(record.exists());
        assert_eq!(device.now(), NUL_WITH.replace("AC", "S-1-15-2-1"));
    }

    #[test]
    fn with_persist_the_copy_and_the_task_are_made_once() {
        let dir = TestDir::new("winconfine-nul-persist");
        let record = record_path(dir.path());
        let (device, tasks, files) = (Fake::new(NUL), FakeTasks::default(), FakeProgram::default());

        let first = allow_with(&device, &tasks, &files, &record, &program(), true).unwrap();

        assert_eq!(first.entry, Allowed::Added);
        assert_eq!(
            first.persisted,
            Some(Persisted {
                copied: true,
                task_made: true
            })
        );
        assert!(task_is_ours(
            tasks.xml.borrow().as_ref().unwrap(),
            &program()
        ));

        // The second run: nothing is made again.
        let second = allow_with(&device, &tasks, &files, &record, &program(), true).unwrap();

        assert_eq!(second.entry, Allowed::AlreadyThere);
        assert_eq!(
            second.persisted,
            Some(Persisted {
                copied: false,
                task_made: false
            })
        );
    }

    #[test]
    fn a_task_that_cannot_be_made_takes_the_entry_and_the_copy_out_again() {
        let dir = TestDir::new("winconfine-nul-rollback");
        let record = record_path(dir.path());
        let device = Fake::new(NUL);
        let tasks = FakeTasks {
            fail_create: true,
            ..FakeTasks::default()
        };
        let files = FakeProgram::default();

        let error = allow_with(&device, &tasks, &files, &record, &program(), true).unwrap_err();

        assert!(error.contains("schtasks refused"), "{error}");
        assert!(error.contains("taken out again"), "{error}");
        assert_eq!(device.now(), NUL);
        assert!(!record.exists());
        assert!(files.there.borrow().is_empty());
        assert!(tasks.xml.borrow().is_none());
    }

    #[test]
    fn a_task_that_does_not_read_back_as_written_is_deleted_again_and_the_entry_goes() {
        let dir = TestDir::new("winconfine-nul-readback");
        let record = record_path(dir.path());
        let device = Fake::new(NUL);
        let tasks = FakeTasks {
            wrong_xml: true,
            ..FakeTasks::default()
        };
        let files = FakeProgram::default();

        let error = allow_with(&device, &tasks, &files, &record, &program(), true).unwrap_err();

        assert!(error.contains("does not read back as written"), "{error}");
        assert!(
            tasks.xml.borrow().is_none(),
            "the task this run made stayed"
        );
        assert_eq!(device.now(), NUL);
        assert!(!record.exists() && files.there.borrow().is_empty());
    }

    #[test]
    fn a_task_of_that_name_that_is_not_ours_is_refused_and_left_alone() {
        let dir = TestDir::new("winconfine-nul-foreign-task");
        let record = record_path(dir.path());
        let device = Fake::new(NUL);
        let foreign = task_xml(Path::new(r"C:\Users\someone\their-program.exe"));
        let tasks = FakeTasks {
            xml: RefCell::new(Some(foreign.clone())),
            ..FakeTasks::default()
        };
        let files = FakeProgram::default();

        let error = allow_with(&device, &tasks, &files, &record, &program(), true).unwrap_err();

        assert!(error.contains("was not replaced"), "{error}");
        assert_eq!(tasks.xml.borrow().as_deref(), Some(foreign.as_str()));
        assert_eq!(device.now(), NUL);
        assert!(!record.exists());

        // And the removal leaves it where it is, whatever else it does.
        let removal = deny_with(&device, &tasks, &files, &record, &program()).unwrap();

        assert_eq!(removal.task, TaskOutcome::NotOurs);
        assert_eq!(tasks.xml.borrow().as_deref(), Some(foreign.as_str()));
    }

    #[test]
    fn an_entry_made_by_hand_gets_no_task_and_no_copy_even_with_persist() {
        let dir = TestDir::new("winconfine-nul-foreign-persist");
        let record = record_path(dir.path());
        let (device, tasks, files) = (
            Fake::new(NUL_WITH),
            FakeTasks::default(),
            FakeProgram::default(),
        );

        let done = allow_with(&device, &tasks, &files, &record, &program(), true).unwrap();

        assert_eq!(done.entry, Allowed::Foreign);
        assert!(done.persisted.is_none());
        assert!(tasks.xml.borrow().is_none() && files.there.borrow().is_empty());
    }

    #[test]
    fn the_removal_goes_task_then_entry_then_copy_and_restores_the_list() {
        let dir = TestDir::new("winconfine-nul-order");
        let record = record_path(dir.path());
        let log = Log::default();
        let device = Fake::logged(NUL, &log);
        let tasks = FakeTasks {
            log: log.clone(),
            ..FakeTasks::default()
        };
        let files = FakeProgram {
            log: log.clone(),
            ..FakeProgram::default()
        };

        allow_with(&device, &tasks, &files, &record, &program(), true).unwrap();
        log.borrow_mut().clear();

        let removal = deny_with(&device, &tasks, &files, &record, &program()).unwrap();

        assert_eq!(removal.task, TaskOutcome::Deleted);
        assert_eq!(removal.entry, Denied::Restored);
        assert_eq!(removal.copy, Ok(true));
        assert_eq!(*log.borrow(), ["task", "entry", "copy"]);
        assert_eq!(device.now(), NUL);
        assert!(!record.exists());
    }

    #[test]
    fn a_removal_with_no_record_still_deletes_our_task_and_a_leftover_copy_and_leaves_the_device() {
        let dir = TestDir::new("winconfine-nul-orphan");
        let record = record_path(dir.path());
        // An entry that nothing explains (no record), a task of ours, a copy.
        let device = Fake::new(NUL_WITH);
        let tasks = FakeTasks {
            xml: RefCell::new(Some(task_xml(&program()))),
            ..FakeTasks::default()
        };
        let files = FakeProgram::default();

        files.there.borrow_mut().insert(program());

        let removal = deny_with(&device, &tasks, &files, &record, &program()).unwrap();

        assert_eq!(removal.task, TaskOutcome::Deleted);
        assert_eq!(
            removal.entry,
            Denied::NoRecord {
                foreign_entry: true
            }
        );
        assert_eq!(removal.copy, Ok(true));
        assert_eq!(device.now(), NUL_WITH);
        assert_eq!(*device.sets.borrow(), 0);
    }

    #[test]
    fn a_second_removal_with_no_record_and_no_task_still_removes_a_copy_left_behind() {
        let dir = TestDir::new("winconfine-nul-leftover");
        let record = record_path(dir.path());
        let (device, tasks, files) = (Fake::new(NUL), FakeTasks::default(), FakeProgram::default());

        files.there.borrow_mut().insert(program());

        let removal = deny_with(&device, &tasks, &files, &record, &program()).unwrap();

        assert_eq!(removal.task, TaskOutcome::Absent);
        assert_eq!(
            removal.entry,
            Denied::NoRecord {
                foreign_entry: false
            }
        );
        assert_eq!(removal.copy, Ok(true));
        assert!(files.there.borrow().is_empty());

        // And with nothing left, it says there was nothing.
        let again = deny_with(&device, &tasks, &files, &record, &program()).unwrap();

        assert_eq!(again.copy, Ok(false));
    }
}
