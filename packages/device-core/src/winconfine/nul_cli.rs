//! The three subcommands of `neore-host` that add, take out and look at the entry of `nul_access.rs`: `windows-allow-nul`,
//! `windows-deny-nul` and `windows-nul-status`. Windows only. The first two refuse to run unless the process is elevated, say what they
//! changed (and what they left alone) and do nothing a second time; the third changes nothing and needs no administrator.
//!
//! `windows-allow-nul` makes the entry and its record and **nothing else**. `--persist` also copies this program into the record's folder
//! and registers a boot task that runs the copy with `--reapply`; `--reapply` is what that task runs. The copy is the program the task
//! runs as the system, so it is **taken from the program that was started**: run `windows-allow-nul --persist` from a copy of the host
//! that only administrators can write (never from the per-user install folder, where a standard user could replace it first).

use std::path::{Path, PathBuf};
use std::process::Command;

use super::jsonfile;
use super::machine_cli::{
    denied_text, private_folder, require_elevation, EXIT_FAILED, EXIT_OK, EXIT_USAGE,
};
use super::nul_access::{self, Allowed, Program, Reapplied, Removal, TaskOutcome, Tasks};
use super::win::{self, NulDevice};
use crate::winpath;
use crate::winsys::is_elevated;

/// `windows-allow-nul` found an entry that gives the same rights and **no record of this program's making it** (made by hand, or its
/// record was lost): nothing was changed and nothing survives a restart. Not 0, so a script that wants the entry can tell.
pub const EXIT_FOREIGN: i32 = 4;

const PERSIST: &str = "--persist";

/// `neore-host windows-allow-nul [--persist | --reapply]`, `windows-deny-nul` and `windows-nul-status`.
pub fn main(command: &str, rest: &[String]) -> i32 {
    let allow = command == "windows-allow-nul";
    let reapply = allow && rest == [nul_access::REAPPLY];
    let persist = allow && rest == [PERSIST];

    if !rest.is_empty() && !reapply && !persist {
        eprintln!(
            "usage: neore-host {command}{}",
            if allow {
                " [--persist | --reapply]"
            } else {
                " (no arguments)"
            }
        );

        return EXIT_USAGE;
    }

    if command == "windows-nul-status" {
        return status();
    }

    if let Err(code) = require_elevation(command) {
        return code;
    }

    let outcome = match command {
        _ if reapply => reapply_entry().map(|text| (text, EXIT_OK)),
        "windows-allow-nul" => allow_entry(persist),
        _ => deny_entry(),
    };

    match outcome {
        Ok((text, EXIT_OK)) => {
            println!("{text}");

            EXIT_OK
        }
        Ok((text, code)) => {
            eprintln!("neore-host {command}: {text}");

            code
        }
        Err(error) => {
            eprintln!("neore-host {command}: {error}. Nothing else was changed.");

            EXIT_FAILED
        }
    }
}

fn record_and_program() -> Result<(PathBuf, PathBuf, PathBuf), String> {
    let folder = private_folder()?;
    let record = nul_access::record_path(&folder);
    let program = folder.join(nul_access::PROGRAM_FILE);

    Ok((folder, record, program))
}

/// What the task runs at every start: the entry back, only with a valid record.
fn reapply_entry() -> Result<String, String> {
    let (_, record, _) = record_and_program()?;

    Ok(match nul_access::reapply(&NulDevice, &record)? {
        Reapplied::Added => {
            "Put the entry for ALL APPLICATION PACKAGES back on the NUL device.".to_owned()
        }
        Reapplied::AlreadyThere => {
            "The NUL device has the entry already. Nothing was changed.".to_owned()
        }
    })
}

fn allow_entry(persist: bool) -> Result<(String, i32), String> {
    let (folder, record, program) = record_and_program()?;
    let done = nul_access::allow_with(
        &NulDevice,
        &SystemTasks { folder: &folder },
        &SystemProgram { folder: &folder },
        &record,
        &program,
        persist,
    )?;

    if done.entry == Allowed::Foreign {
        return Ok((
            format!(
                "the NUL device already has an entry that gives ALL APPLICATION PACKAGES these rights, and this program has no record of making it (made by hand, or its record was lost). Nothing was changed and nothing was made: that entry is lost at every restart, and this program does not own it. To make this program own it, remove that entry and run this again: {}.",
                nul_access::MANUAL_REMOVAL
            ),
            EXIT_FOREIGN,
        ));
    }

    let rights = format!("0x{:x}", nul_access::RIGHTS);
    let text = match (&done.entry, &done.persisted) {
        (Allowed::Added, None) => format!(
            "Added one entry to the permissions of the NUL device: ALL APPLICATION PACKAGES may open it with {rights} (what Everyone has on it, without the right to change permissions). The device discards what is written and reads as empty. That is all. The permissions it had are saved in {record}. Nothing puts the entry back at start: it lasts until the next restart. To have it at every start, run neore-host windows-allow-nul --persist (a copy of this program in {folder} and a boot task that runs it as the system), or let a startup script of the computer's management run neore-host windows-allow-nul --reapply. To undo it exactly: neore-host windows-deny-nul.",
            record = record.display(),
            folder = folder.display()
        ),
        (Allowed::Added, Some(_)) => format!(
            "Added one entry to the permissions of the NUL device: ALL APPLICATION PACKAGES may open it with {rights} (what Everyone has on it, without the right to change permissions). The device discards what is written and reads as empty. That is all. The permissions it had are saved in {}. The entry is lost at every restart, so the task \"{}\" puts it back at start (it runs {}). To undo it exactly: neore-host windows-deny-nul.",
            record.display(),
            nul_access::TASK_NAME,
            program.display()
        ),
        (_, Some(persisted)) if persisted.copied || persisted.task_made => format!(
            "The NUL device has the entry already. Put the task \"{}\" and its program {} in order (they were missing or out of date).",
            nul_access::TASK_NAME,
            program.display()
        ),
        (_, Some(_)) => "The NUL device has the entry already, and the task and its program are in place. Nothing was changed.".to_owned(),
        (_, None) => "The NUL device has the entry already. Nothing was changed.".to_owned(),
    };

    Ok((text, EXIT_OK))
}

fn deny_entry() -> Result<(String, i32), String> {
    let (folder, record, program) = record_and_program()?;
    let removal = nul_access::deny_with(
        &NulDevice,
        &SystemTasks { folder: &folder },
        &SystemProgram { folder: &folder },
        &record,
        &program,
    )?;

    Ok(removal_text(&removal, &program))
}

/// What a removal says, and how it ends: a copy of the program that could not be removed is a failure (the task is gone, so nothing
/// runs it, but the removal is not done).
fn removal_text(removal: &Removal, program: &Path) -> (String, i32) {
    let mut parts = Vec::new();

    match removal.task {
        TaskOutcome::Deleted => {
            parts.push(format!("Deleted the task \"{}\".", nul_access::TASK_NAME))
        }
        TaskOutcome::NotOurs => parts.push(format!(
            "A task named \"{}\" is there that this program did not make, so it was left.",
            nul_access::TASK_NAME
        )),
        TaskOutcome::Absent => {}
    }

    parts.push(denied_text(
        &removal.entry,
        "the NUL device",
        nul_access::MANUAL_REMOVAL,
    ));

    let mut code = EXIT_OK;

    match &removal.copy {
        Ok(true) => parts.push("Removed the copy of the program the task ran.".to_owned()),
        Ok(false) => {}
        Err(error) => {
            code = EXIT_FAILED;
            parts.push(format!(
                "The copy of the program ({}) could not be removed: {error}.",
                program.display()
            ));
        }
    }

    (parts.join(" "), code)
}

/// What the status says, read by anyone: whether the device has the entry, whether the task is registered and whether the record is
/// there; the last two only an administrator can see when they exist, and a standard user is told so and not that they are absent.
fn status() -> i32 {
    use nul_access::Device;

    let elevated = is_elevated();
    let expected = win::policy_expects_nul_access();
    let entry = NulDevice.dacl().map(|list| nul_access::gives_rights(&list));
    let task = win::task_registered(nul_access::TASK_NAME);
    let record = elevated.then(record_state);

    println!(
        "NUL device entry (ALL APPLICATION PACKAGES, 0x{:x}): {}",
        nul_access::RIGHTS,
        match &entry {
            Ok(Some(true)) => "present",
            Ok(Some(false)) => "absent",
            Ok(None) => "cannot be judged (an entry whose rights are not understood)",
            Err(_) => "cannot be read",
        }
    );

    if let Err(error) = &entry {
        println!("  {error}");
    }

    println!(
        "Scheduled task \"{}\" (only with --persist): {}",
        nul_access::TASK_NAME,
        match &task {
            Ok(Some(true)) => "registered",
            Ok(Some(false)) => "not registered",
            Ok(None) => "cannot be told without an administrator",
            Err(_) => "cannot be read",
        }
    );
    println!(
        "Record of the entry: {}",
        record
            .as_deref()
            .unwrap_or("cannot be told without an administrator")
    );
    println!(
        "Policy NulAccessExpected: {}",
        if expected {
            "1 (this computer is expected to have the entry)"
        } else {
            "not set"
        }
    );

    let present = matches!(entry, Ok(Some(true)));

    if expected && !present {
        println!("The policy expects the entry and the NUL device does not have it. Run neore-host windows-allow-nul as an administrator (or restart, if something re-applies it at start).");

        return EXIT_FAILED;
    }

    if present && matches!(task, Ok(Some(false))) {
        println!("The entry is there and no task of this program puts it back at start: it lasts until the next restart (run windows-allow-nul --persist, or re-apply it from a startup script).");
    }

    EXIT_OK
}

/// The record's state as an administrator reads it, without making or checking the folder (status changes nothing).
fn record_state() -> String {
    let Ok(parent) = win::program_data_folder() else {
        return "cannot be found".to_owned();
    };

    match nul_access::read_record(&nul_access::record_path(&parent.join("Neore"))) {
        Ok(Some(_)) => "present and valid".to_owned(),
        Ok(None) => "absent".to_owned(),
        Err(error) => format!("present but not valid ({error})"),
    }
}

// ─── The program the task runs, and the task ───────────────────────────────────────────────────────────────────────────

/// The copy of this program in the record's folder.
struct SystemProgram<'a> {
    folder: &'a Path,
}

impl Program for SystemProgram<'_> {
    /// Puts a copy of this program at `target` in the record's folder, unless the copy there is the same bytes. It is **synced** (the
    /// file the system runs at boot), and moved into place, so a task that starts meanwhile finds the old file or the new one.
    fn install(&self, target: &Path) -> Result<bool, String> {
        debug_assert_eq!(target.parent(), Some(self.folder));

        let source = std::env::current_exe()
            .map_err(|error| format!("this program's own path is not known: {error}"))?;

        if winpath::same(&source, target) {
            return Ok(false);
        }

        let wanted = std::fs::read(&source)
            .map_err(|error| format!("this program cannot be read to copy it: {error}"))?;

        if std::fs::read(target).is_ok_and(|have| have == wanted) {
            return Ok(false);
        }

        jsonfile::write_synced(target, &wanted).map_err(|error| {
            format!(
                "the program for the task cannot be put in place (is the task running?): {error}"
            )
        })?;

        Ok(true)
    }

    fn remove(&self, target: &Path) -> Result<bool, String> {
        match std::fs::remove_file(target) {
            Ok(()) => Ok(true),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(error) => Err(error.to_string()),
        }
    }
}

/// The task, through `schtasks.exe` by its whole path under the system folder.
struct SystemTasks<'a> {
    folder: &'a Path,
}

fn run_schtasks(arguments: &[&str]) -> Result<(bool, String), String> {
    let program = win::system_folder()?.join("schtasks.exe");
    let output = Command::new(program)
        .args(arguments)
        .output()
        .map_err(|error| format!("schtasks.exe could not be run: {error}"))?;

    Ok((
        output.status.success(),
        format!("{}{}", decode(&output.stdout), decode(&output.stderr)),
    ))
}

/// What `schtasks` printed: UTF-16 when it starts with a byte-order mark, else the console's text.
fn decode(bytes: &[u8]) -> String {
    if bytes.starts_with(&[0xFF, 0xFE]) {
        let (pairs, _) = bytes[2..].as_chunks::<2>();
        let units: Vec<u16> = pairs.iter().map(|pair| u16::from_le_bytes(*pair)).collect();

        return String::from_utf16_lossy(&units);
    }

    String::from_utf8_lossy(bytes).into_owned()
}

impl Tasks for SystemTasks<'_> {
    fn xml(&self) -> Result<Option<String>, String> {
        if win::task_registered(nul_access::TASK_NAME)? == Some(false) {
            return Ok(None);
        }

        let (ok, text) = run_schtasks(&["/Query", "/TN", nul_access::TASK_NAME, "/XML"])?;

        if ok {
            return Ok(Some(text));
        }

        Err(format!(
            "the task \"{}\" could not be read: {}",
            nul_access::TASK_NAME,
            text.trim()
        ))
    }

    /// No `/F`: a task of that name that appeared since [`Tasks::xml`] looked is refused, not replaced.
    fn create(&self, program: &Path) -> Result<(), String> {
        let file = self.folder.join("nul-access-task.xml");
        let mut bytes = vec![0xFF, 0xFE];

        bytes.extend(
            nul_access::task_xml(program)
                .encode_utf16()
                .flat_map(u16::to_le_bytes),
        );
        std::fs::write(&file, bytes)
            .map_err(|error| format!("the task's file cannot be written: {error}"))?;

        let made = run_schtasks(&[
            "/Create",
            "/TN",
            nul_access::TASK_NAME,
            "/XML",
            &file.to_string_lossy(),
        ]);

        let _ = std::fs::remove_file(&file);

        let (ok, text) = made?;

        if ok {
            Ok(())
        } else {
            Err(format!(
                "the task \"{}\" could not be made: {}",
                nul_access::TASK_NAME,
                text.trim()
            ))
        }
    }

    fn delete(&self) -> Result<(), String> {
        let (ok, text) = run_schtasks(&["/Delete", "/TN", nul_access::TASK_NAME, "/F"])?;

        if !ok && win::task_registered(nul_access::TASK_NAME)? != Some(false) {
            return Err(format!(
                "the task \"{}\" could not be deleted: {}",
                nul_access::TASK_NAME,
                text.trim()
            ));
        }

        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stray_argument_is_a_usage_error_before_anything_is_looked_at() {
        assert_eq!(main("windows-allow-nul", &["x".into()]), EXIT_USAGE);
        assert_eq!(
            main("windows-allow-nul", &["--reapply".into(), "y".into()]),
            EXIT_USAGE
        );
        assert_eq!(
            main(
                "windows-allow-nul",
                &["--persist".into(), "--reapply".into()]
            ),
            EXIT_USAGE
        );
        // The two arguments are the allow command's: the others take none.
        assert_eq!(main("windows-deny-nul", &["--reapply".into()]), EXIT_USAGE);
        assert_eq!(main("windows-deny-nul", &["--persist".into()]), EXIT_USAGE);
        assert_eq!(
            main("windows-nul-status", &["--persist".into()]),
            EXIT_USAGE
        );
    }

    #[test]
    fn schtasks_text_in_either_encoding_is_read() {
        let units: Vec<u8> = "<Task/>"
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect();
        let mut with_mark = vec![0xFF, 0xFE];

        with_mark.extend(units);

        assert_eq!(decode(&with_mark), "<Task/>");
        assert_eq!(decode(b"<Task/>"), "<Task/>");
    }

    #[test]
    fn a_copy_that_cannot_be_removed_ends_the_removal_in_a_failure_and_says_which() {
        let removal = Removal {
            task: TaskOutcome::Deleted,
            entry: nul_access::Denied::Restored,
            copy: Err("access denied".into()),
        };
        let (text, code) = removal_text(&removal, Path::new(r"C:\x\neore-host-nul.exe"));

        assert_eq!(code, EXIT_FAILED);
        assert!(text.contains("could not be removed") && text.contains("exactly as they were"));
    }
}
