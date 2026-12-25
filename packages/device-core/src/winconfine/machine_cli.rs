//! The two subcommands of `neore-host` that add and take out the machine-wide entry of `machine.rs`: `windows-allow-home-folders` and
//! `windows-deny-home-folders`. Windows only. Each refuses to run unless the process is elevated, says what it changed (and what it
//! left alone), and does nothing a second time. Neither takes an argument: the folder is the one that holds the home folders, and the
//! record is in the machine's own program data folder, in a folder only an administrator may write.

use std::path::{Path, PathBuf};
use std::{io, mem};

use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;
use windows_sys::Win32::Storage::FileSystem::CreateDirectoryW;

use super::dacl;
use super::journal::Store;
use super::machine::{self, Allowed, Denied};
use super::win::{self, Disk};
use crate::winsys::{wide_os, Descriptor};

pub use crate::winsys::is_elevated;

/// The exit codes: what a script that installs or removes the entry can tell apart.
pub const EXIT_OK: i32 = 0;
pub const EXIT_FAILED: i32 = 1;
pub const EXIT_USAGE: i32 = 2;
pub const EXIT_NOT_ELEVATED: i32 = 3;

/// What the record's folder is made with: the system and the administrators only, not inheriting from `ProgramData` (whose own list
/// lets every user make files and folders there).
///
/// Owned by the administrators (`O:BA`, which an elevated administrator may give: the folder is then not a name of the person who runs
/// this, whom a process of theirs that is not elevated could stand for) and with the owner held to reading the permissions, for the
/// folder and for what it will hold (`OW`, inherited).
const PRIVATE_FOLDER: &str = "O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;RC;;;OW)";

/// The folder the record lives in, under the machine's program data folder **as the system's settings name it** (`win::program_data_folder`,
/// never the `ProgramData` variable, which a process of the same user can set for itself).
///
/// The program data folder must be one nobody but the system and the administrators can replace the record's folder in (its default
/// lets users create things in it, which is not that). The record's folder is made atomically with [`PRIVATE_FOLDER`] if it is not
/// there, and **refused** if it is there and was not made by an administrator or does not hold only administrators' access (a
/// standard user may create a folder in `ProgramData` first, and an elevated command must not read or write a file in a folder such a
/// user can change).
pub(super) fn private_folder() -> Result<PathBuf, String> {
    let parent = win::program_data_folder()?;
    let folder = parent.join("Neore");

    if dacl::others_can_replace(&Disk.dacl(&parent)?) {
        return Err("the program data folder lets users replace what is in it, so the record was not put there and nothing was changed".into());
    }

    if !folder.exists() {
        make_private(&folder)?;
    }

    // A link is not the folder: whatever it leads to is not what was made here.
    if Disk.seen(&folder)?.facts.reparse {
        return Err(
            "the folder for the record is a link, so it was not used and nothing was changed"
                .into(),
        );
    }

    // What the folder holds is told in the refusal: the owner and the permissions are names and numbers of this machine's accounts, which
    // the administrator who runs this is the one to read.
    let owner = win::owner_text(&folder)?;
    let access = Disk.dacl(&folder)?;

    if !dacl::trusted_owner(&owner) {
        return Err(format!(
            "the folder for the record is not owned by the system or the administrators ({owner}), so it was not used and nothing was changed (remove it from an administrator prompt and run this again)"
        ));
    }

    if !dacl::only_trusted_access(&access) {
        return Err(format!(
            "the folder for the record gives access to someone who is not an administrator ({access}), so it was not used and nothing was changed (remove it from an administrator prompt and run this again)"
        ));
    }

    Ok(folder)
}

/// Makes `folder` with [`PRIVATE_FOLDER`], atomically. A folder that is there already (someone else made it between the look and the
/// making) is left to the checks of the caller, which judge it as they judge any other.
fn make_private(folder: &Path) -> Result<(), String> {
    let descriptor = Descriptor::from_sddl(PRIVATE_FOLDER)?;
    let attributes = SECURITY_ATTRIBUTES {
        nLength: mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor.as_ptr(),
        bInheritHandle: 0,
    };

    // SAFETY: a NUL-terminated path and attributes that live through the call.
    let made = unsafe { CreateDirectoryW(wide_os(folder.as_os_str()).as_ptr(), &attributes) };
    let error = io::Error::last_os_error();

    if made != 0 || error.kind() == io::ErrorKind::AlreadyExists {
        return Ok(());
    }

    Err(format!(
        "the folder for the record could not be made: {error}"
    ))
}

pub(super) fn require_elevation(command: &str) -> Result<(), i32> {
    if is_elevated() {
        return Ok(());
    }

    eprintln!(
        "neore-host {command}: this needs an administrator. Run it from a command prompt opened with \"Run as administrator\". Nothing was changed."
    );

    Err(EXIT_NOT_ELEVATED)
}

/// `neore-host windows-allow-home-folders` and `windows-deny-home-folders`.
pub fn main(command: &str, rest: &[String]) -> i32 {
    if !rest.is_empty() {
        eprintln!("usage: neore-host {command} (no arguments)");

        return EXIT_USAGE;
    }

    if let Err(code) = require_elevation(command) {
        return code;
    }

    let outcome = (|| -> Result<String, String> {
        let folder =
            machine::users_folder().ok_or("the folder that holds the home folders is not known")?;
        let record = machine::record_path(&private_folder()?);

        match command {
            "windows-allow-home-folders" => allow(&folder, &record),
            _ => deny(&folder, &record),
        }
    })();

    match outcome {
        Ok(text) => {
            println!("{text}");

            EXIT_OK
        }
        Err(error) => {
            eprintln!("neore-host {command}: {error}. Nothing else was changed.");

            EXIT_FAILED
        }
    }
}

fn allow(folder: &Path, record: &Path) -> Result<String, String> {
    Ok(match machine::allow(&Disk, folder, record)? {
        Allowed::Added => format!(
            "Added one entry to the permissions of {folder}: ALL APPLICATION PACKAGES may read attributes of the folder and pass through it. That is all: not its contents, and not inherited by anything below it. The permissions it had are saved in {record}. To undo it exactly: neore-host windows-deny-home-folders.",
            folder = folder.display(),
            record = record.display()
        ),
        Allowed::AlreadyThere => format!(
            "{} already has an entry that gives ALL APPLICATION PACKAGES these rights. Nothing was changed.",
            folder.display()
        ),
    })
}

fn deny(folder: &Path, record: &Path) -> Result<String, String> {
    let manual = machine::MANUAL_REMOVAL.replace("<folder>", &folder.to_string_lossy());

    Ok(denied_text(
        &machine::deny(&Disk, folder, record)?,
        &folder.display().to_string(),
        &manual,
    ))
}

/// What a removal says, for the `subject` whose permissions it was about (a folder's path, "the NUL device") and with `manual` as the way
/// to take out an entry this program did not make. One text for both machine-wide entries, so they say the same things the same way.
pub(super) fn denied_text(outcome: &Denied, subject: &str, manual: &str) -> String {
    match outcome {
        Denied::Restored => format!(
            "Put the permissions of {subject} back exactly as they were before the entry was added."
        ),
        Denied::EntryRemoved => format!(
            "Took out the entry this program added to {subject}. Its permissions had been changed since, so the rest was left as it is now."
        ),
        Denied::NothingToRemove => format!(
            "There is nothing of this program's on {subject} (it was removed already). Nothing was changed."
        ),
        Denied::NoRecord { foreign_entry: false } => format!(
            "This program has no record of adding an entry to {subject}, and none is there. Nothing was changed."
        ),
        Denied::NoRecord { foreign_entry: true } => format!(
            "This program has no record of adding an entry to {subject}, so it changed nothing; an entry for ALL APPLICATION PACKAGES is there all the same (made by hand, or its record was lost). To remove it yourself: {manual}"
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_private_folders_own_text_passes_the_check_it_is_held_to() {
        assert!(dacl::only_trusted_access(
            PRIVATE_FOLDER.trim_start_matches("O:BA")
        ));
        assert!(dacl::trusted_owner("O:BA"));
    }

    #[test]
    fn a_stray_argument_is_a_usage_error_before_anything_is_looked_at() {
        assert_eq!(
            main("windows-allow-home-folders", &["x".into()]),
            EXIT_USAGE
        );
        assert_eq!(
            main(
                "windows-deny-home-folders",
                &["--folder".into(), "C:\\".into()]
            ),
            EXIT_USAGE
        );
    }
}
