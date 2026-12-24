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
const PRIVATE_FOLDER: &str = "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)";

/// The folder the record lives in, under the machine's program data folder **as the system's settings name it** (`win::program_data_folder`,
/// never the `ProgramData` variable, which a process of the same user can set for itself).
///
/// The program data folder must be one nobody but the system and the administrators can replace the record's folder in (its default
/// lets users create things in it, which is not that). The record's folder is made atomically with [`PRIVATE_FOLDER`] if it is not
/// there, and **refused** if it is there and was not made by an administrator or does not hold only administrators' access (a
/// standard user may create a folder in `ProgramData` first, and an elevated command must not read or write a file in a folder such a
/// user can change).
fn private_folder() -> Result<PathBuf, String> {
    let parent = win::program_data_folder()?;
    let folder = parent.join("Neore");

    if dacl::others_can_replace(&Disk.dacl(&parent)?) {
        return Err("the program data folder lets users replace what is in it, so the record was not put there and nothing was changed".into());
    }

    if !folder.exists() {
        let descriptor = Descriptor::from_sddl(PRIVATE_FOLDER)?;
        let attributes = SECURITY_ATTRIBUTES {
            nLength: mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: descriptor.as_ptr(),
            bInheritHandle: 0,
        };

        // SAFETY: a NUL-terminated path and attributes that live through the call.
        let made = unsafe { CreateDirectoryW(wide_os(folder.as_os_str()).as_ptr(), &attributes) };

        if made == 0 {
            let error = io::Error::last_os_error();

            // Someone else made it between the look and the making: judged below like any other that was there.
            if error.kind() != io::ErrorKind::AlreadyExists {
                return Err(format!(
                    "the folder for the record could not be made: {error}"
                ));
            }
        }
    }

    if !dacl::trusted_owner(&win::owner_text(&folder)?)
        || !dacl::only_trusted_access(&Disk.dacl(&folder)?)
    {
        return Err(
            "the folder for the record is not one only an administrator can write, so it was not used and nothing was changed (remove it from an administrator prompt and run this again)"
                .into(),
        );
    }

    Ok(folder)
}

fn require_elevation(command: &str) -> Result<(), i32> {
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

    Ok(match machine::deny(&Disk, folder, record)? {
        Denied::Restored => format!(
            "Put the permissions of {} back exactly as they were before the entry was added.",
            folder.display()
        ),
        Denied::EntryRemoved => format!(
            "Took out the entry this program added to {}. Its permissions had been changed since, so the rest was left as it is now.",
            folder.display()
        ),
        Denied::NothingToRemove => format!(
            "There is nothing of this program's on {} (it was removed already). Nothing was changed.",
            folder.display()
        ),
        Denied::NoRecord { foreign_entry: false } => format!(
            "This program has no record of adding an entry to {}, and none is there. Nothing was changed.",
            folder.display()
        ),
        Denied::NoRecord { foreign_entry: true } => format!(
            "This program has no record of adding an entry to {}, so it changed nothing; an entry for ALL APPLICATION PACKAGES is there all the same (made by hand, or its record was lost). To remove it yourself: {manual}",
            folder.display()
        ),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_private_folders_own_text_passes_the_check_it_is_held_to() {
        assert!(dacl::only_trusted_access(PRIVATE_FOLDER));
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
