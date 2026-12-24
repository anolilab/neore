//! The two subcommands of `neore-host` that add and take out the machine-wide entry of `machine.rs`: `windows-allow-home-folders` and
//! `windows-deny-home-folders`. Windows only. Each refuses to run unless the process is elevated, says what it changed (and what it
//! left alone), and does nothing a second time. Neither takes an argument: the folder is the one that holds the home folders, and the
//! record is in the machine's own program data folder, in a folder only an administrator may write.

use std::path::{Path, PathBuf};
use std::{io, mem, ptr};

use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
use windows_sys::Win32::Security::{
    GetTokenInformation, TokenElevation, SECURITY_ATTRIBUTES, TOKEN_ELEVATION, TOKEN_QUERY,
};
use windows_sys::Win32::Storage::FileSystem::CreateDirectoryW;
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

use super::dacl;
use super::machine::{self, Allowed, Denied};
use super::win::{self, Disk};
use crate::winsys::{wide_os, Descriptor};

/// The exit codes: what a script that installs or removes the entry can tell apart.
pub const EXIT_OK: i32 = 0;
pub const EXIT_FAILED: i32 = 1;
pub const EXIT_USAGE: i32 = 2;
pub const EXIT_NOT_ELEVATED: i32 = 3;

/// What the record's folder is made with: the system and the administrators only, not inheriting from `ProgramData` (whose own list
/// lets every user make files and folders there).
const PRIVATE_FOLDER: &str = "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)";

/// Whether this process runs with an elevated token (an administrator who answered the prompt, or an account that is never asked).
pub fn is_elevated() -> bool {
    let mut token: HANDLE = ptr::null_mut();

    // SAFETY: the pseudo handle of this process and an out-parameter for the token.
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
        return false;
    }

    let mut elevation: TOKEN_ELEVATION = unsafe { mem::zeroed() };
    let mut length = 0u32;

    // SAFETY: a zeroed `TOKEN_ELEVATION` the call fills, with its size.
    let read = unsafe {
        GetTokenInformation(
            token,
            TokenElevation,
            ptr::addr_of_mut!(elevation).cast(),
            mem::size_of::<TOKEN_ELEVATION>() as u32,
            &mut length,
        )
    };

    // SAFETY: the token opened above, closed once.
    unsafe { CloseHandle(token) };

    read != 0 && elevation.TokenIsElevated != 0
}

/// The machine's program data folder, from the environment the system gave this process.
fn program_data() -> Option<PathBuf> {
    std::env::var_os("ProgramData")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
}

/// Whether an owner (`O:BA`) is the administrators or the system.
fn trusted_owner(text: &str) -> bool {
    matches!(
        text.strip_prefix("O:"),
        Some("BA" | "SY" | "S-1-5-32-544" | "S-1-5-18")
    )
}

/// Whether every allow entry of a folder's permissions is for the system or the administrators, and none is inherited into it: a
/// user who can write there could swap what an elevated removal reads.
fn only_administrators(descriptor: &str) -> bool {
    let Some((header, entries)) = dacl::split(descriptor) else {
        return false;
    };

    header.contains('P')
        && entries.iter().all(|entry| {
            let mut parts = entry.split(';');
            let kind = parts.next().unwrap_or("");
            let trustee = entry.rsplit(';').next().unwrap_or("");

            kind != "A" || matches!(trustee, "SY" | "BA" | "S-1-5-18" | "S-1-5-32-544")
        })
}

/// The folder the record lives in: made with [`PRIVATE_FOLDER`] if it is not there, and **refused** if it is there and was not made
/// by an administrator (a standard user may create a folder in `ProgramData`, and an elevated command must not read or write a
/// file in a folder such a user can change).
fn private_folder() -> Result<PathBuf, String> {
    let folder = program_data()
        .ok_or("the program data folder is not known")?
        .join("Neore");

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

    let owner = win::owner_text(&folder)?;
    let permissions = {
        use super::journal::Store;

        Disk.dacl(&folder)?
    };

    if !trusted_owner(&owner) || !only_administrators(&permissions) {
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
        Allowed::Added { .. } => format!(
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
    fn only_the_system_and_the_administrators_may_own_or_write_the_records_folder() {
        assert!(trusted_owner("O:BA") && trusted_owner("O:SY"));
        assert!(
            !trusted_owner("O:BU") && !trusted_owner("O:S-1-5-21-1-2-3-1001") && !trusted_owner("")
        );

        assert!(only_administrators("D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)"));
        // Inheriting from ProgramData would let every user create files in it.
        assert!(!only_administrators("D:AI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)"));
        assert!(!only_administrators(
            "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;BU)"
        ));
        assert!(!only_administrators(
            "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;S-1-5-21-1-2-3-1001)"
        ));
        assert!(!only_administrators("D:"));
        // A deny entry gives nothing.
        assert!(only_administrators("D:P(D;;FW;;;BU)(A;OICI;FA;;;SY)"));
    }

    #[test]
    fn the_private_folders_own_text_passes_its_own_check() {
        assert!(only_administrators(PRIVATE_FOLDER));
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
