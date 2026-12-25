//! The machine-wide entry on the folder that holds the home folders: the two subcommands of `neore-host`, run for real against
//! `C:\Users`, which must be exactly as it was afterwards. They need an elevated administrator (both hosted runners are one); a run as
//! a standard user checks only that the subcommands refuse and change nothing.

use std::path::PathBuf;
use std::process::{Command, Output};

use device_core::winconfine::journal::Store;
use device_core::winconfine::machine::{self, RECORD_FILE};
use device_core::winconfine::machine_cli::{is_elevated, EXIT_NOT_ELEVATED, EXIT_OK, EXIT_USAGE};
use device_core::winconfine::reach::{self, Fact};
use device_core::winconfine::Disk;

use crate::setup;

fn host(arguments: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_neore-host"))
        .args(arguments)
        .output()
        .unwrap()
}

fn text(output: &Output) -> String {
    format!(
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    )
}

fn users() -> PathBuf {
    machine::users_folder().expect("the folder that holds the home folders")
}

fn record() -> PathBuf {
    PathBuf::from(std::env::var_os("ProgramData").unwrap())
        .join("Neore")
        .join(RECORD_FILE)
}

/// Takes the entry out whatever a test did, so a failed assertion does not leave the runner changed.
struct Cleanup;

impl Drop for Cleanup {
    fn drop(&mut self) {
        let _ = host(&["windows-deny-home-folders"]);
    }
}

#[test]
fn a_stray_argument_is_refused_and_nothing_is_looked_at() {
    let _serial = setup();
    let output = host(&["windows-allow-home-folders", "extra"]);

    assert_eq!(output.status.code(), Some(EXIT_USAGE), "{}", text(&output));
    assert!(text(&output).contains("usage"), "{}", text(&output));
}

#[test]
fn without_elevation_both_subcommands_refuse_and_change_nothing() {
    let _serial = setup();

    if is_elevated() {
        eprintln!("SKIPPED: this account is an elevated administrator");

        return;
    }

    let before = Disk.dacl(&users()).unwrap();

    for command in ["windows-allow-home-folders", "windows-deny-home-folders"] {
        let output = host(&[command]);

        assert_eq!(
            output.status.code(),
            Some(EXIT_NOT_ELEVATED),
            "{}",
            text(&output)
        );
        assert!(text(&output).contains("administrator"), "{}", text(&output));
        assert!(
            text(&output).contains("Nothing was changed"),
            "{}",
            text(&output)
        );
    }

    assert_eq!(Disk.dacl(&users()).unwrap(), before);
}

#[test]
fn the_grant_gives_the_containers_a_way_through_the_users_folder_and_the_removal_restores_it_exactly(
) {
    let _serial = setup();

    if !is_elevated() {
        eprintln!("SKIPPED: this account is not an elevated administrator");

        return;
    }

    let folder = users();
    let before = Disk.dacl(&folder).unwrap();

    if reach::fact_of(&before, None) == Fact::Reaches {
        eprintln!(
            "SKIPPED: an entry that does this is on {} already",
            folder.display()
        );

        return;
    }

    let _cleanup = Cleanup;
    let added = host(&["windows-allow-home-folders"]);

    assert_eq!(added.status.code(), Some(EXIT_OK), "{}", text(&added));
    assert!(text(&added).contains("Added one entry"), "{}", text(&added));
    assert!(record().is_file(), "no record of the grant");

    // The folder now gives the containers what the shell needs to enter a folder below it, and nothing is saved with a new entry
    // but that one: the rights are the narrow set, not inherited.
    let during = Disk.dacl(&folder).unwrap();

    assert_eq!(reach::fact_of(&during, None), Fact::Reaches, "{during}");
    assert_ne!(during, before);
    assert!(during.contains("0x1000a0"), "{during}");

    // A second grant changes nothing.
    let again = host(&["windows-allow-home-folders"]);

    assert_eq!(again.status.code(), Some(EXIT_OK), "{}", text(&again));
    assert!(text(&again).contains("already"), "{}", text(&again));
    assert_eq!(Disk.dacl(&folder).unwrap(), during);

    // The removal: the descriptor is the text it was, character for character, and the record is gone.
    let removed = host(&["windows-deny-home-folders"]);

    assert_eq!(removed.status.code(), Some(EXIT_OK), "{}", text(&removed));
    assert!(
        text(&removed).contains("exactly as they were"),
        "{}",
        text(&removed)
    );
    assert_eq!(Disk.dacl(&folder).unwrap(), before);
    assert!(!record().exists(), "the record stayed");

    // A second removal changes nothing and says so.
    let twice = host(&["windows-deny-home-folders"]);

    assert_eq!(twice.status.code(), Some(EXIT_OK), "{}", text(&twice));
    assert_eq!(Disk.dacl(&folder).unwrap(), before);
}

#[test]
fn a_grant_that_was_killed_before_it_changed_anything_leaves_nothing_to_undo() {
    let _serial = setup();

    if !is_elevated() {
        eprintln!("SKIPPED: this account is not an elevated administrator");

        return;
    }

    let folder = users();
    let before = Disk.dacl(&folder).unwrap();

    if reach::fact_of(&before, None) == Fact::Reaches {
        eprintln!(
            "SKIPPED: an entry that does this is on {} already",
            folder.display()
        );

        return;
    }

    let _cleanup = Cleanup;

    // What a grant killed between writing its record and changing the folder leaves: the record, the folder as found.
    let found = machine::Record {
        version: 1,
        folder: folder.to_string_lossy().into_owned(),
        found: before.clone(),
    };

    // The program makes the folder for the record itself (a folder anyone else made would be refused), so a grant and its removal come
    // first; then the record is put there as that crash would have left it.
    assert_eq!(
        host(&["windows-allow-home-folders"]).status.code(),
        Some(EXIT_OK)
    );
    assert_eq!(
        host(&["windows-deny-home-folders"]).status.code(),
        Some(EXIT_OK)
    );
    assert_eq!(Disk.dacl(&folder).unwrap(), before);

    std::fs::write(record(), serde_json::to_vec(&found).unwrap()).unwrap();

    let removed = host(&["windows-deny-home-folders"]);

    assert_eq!(removed.status.code(), Some(EXIT_OK), "{}", text(&removed));
    assert!(
        text(&removed).contains("nothing of this program's"),
        "{}",
        text(&removed)
    );
    assert_eq!(Disk.dacl(&folder).unwrap(), before);
    assert!(!record().exists(), "the record stayed");
}

/// What this machine's `ProgramData` and the record's folder are, as text (account numbers of the machine, no secret): for the log, so
/// a runner whose descriptors differ from the ones the check was written against shows them. It asserts only that `ProgramData`
/// passes the check, since the commands refuse a `ProgramData` that does not.
#[test]
fn the_program_data_folder_of_this_machine_is_one_the_commands_accept() {
    let _serial = setup();
    let describe = |folder: &str| {
        let output = Command::new("powershell")
            .args([
                "-NoProfile",
                "-Command",
                &format!(
                    "if (Test-Path '{folder}') {{ $a = Get-Acl '{folder}'; $a.Owner; $a.Sddl }} else {{ 'missing' }}"
                ),
            ])
            .output()
            .unwrap();

        String::from_utf8_lossy(&output.stdout).replace('\n', " | ")
    };
    let program_data = describe(r"C:\ProgramData");

    eprintln!("PROGRAMDATA {program_data}");
    eprintln!("RECORD FOLDER {}", describe(r"C:\ProgramData\Neore"));

    let sddl = program_data
        .rsplit(" | ")
        .nth(1)
        .unwrap_or_default()
        .trim()
        .to_owned();

    assert!(
        !device_core::winconfine::dacl::others_can_replace(&sddl),
        "this machine's ProgramData lets users replace what is in it: {sddl}"
    );
}
