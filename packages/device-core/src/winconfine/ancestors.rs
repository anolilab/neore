//! The folders on the way to an approved folder (Tier B), as text.
//!
//! PowerShell's file system provider looks at **every folder above** a folder it enters (it asks for their attributes while it
//! spells the path), and an AppContainer has no access to `C:\Users` or the person's profile folder: measured, `Set-Location` into
//! the approved folder failed with "Access to the path 'C:\Users' is denied" although every file inside it could be read. So the
//! session's identity is given, on each ancestor, the three rights that let it learn the folder exists and pass through it, and
//! **nothing that lists it** ([`RIGHTS`]); the entry is not inherited, so it covers that one folder and nothing below.
//!
//! This module only names the folders. Parsing Windows path syntax is plain text work, so its tests run on every platform.

/// `SYNCHRONIZE | FILE_READ_ATTRIBUTES | FILE_TRAVERSE`: the smallest set that lets a handle to the folder be opened and the folder
/// be passed through. Not `FILE_LIST_DIRECTORY`, a data right, extended attributes or `READ_CONTROL`: no name of anything in an
/// ancestor becomes visible, and the container learns only that the ancestor exists, which the path of its own folder already says.
pub const RIGHTS: u32 = 0x0010_0000 | 0x0000_0080 | 0x0000_0020;

/// The folders above `root` (a drive path, plain `C:\a\b` or verbatim `\\?\C:\a\b`), outermost first, the drive's root included
/// and `root` itself not, spelled in the form `root` has. A network path, a device path, a relative path and a path with `.` or `..`
/// in it are refused: an approved folder is the real path of a folder on a local drive, which these are not.
pub fn of(root: &str) -> Result<Vec<String>, String> {
    let refused = |why: &str| Err(format!("{root}: {why}"));
    let (prefix, rest) = match root.strip_prefix(r"\\?\") {
        Some(after) if after.starts_with("UNC\\") || after.starts_with("unc\\") => {
            return refused("a network path has no folders to give access to one by one")
        }
        Some(after) => (r"\\?\", after),
        None if root.starts_with(r"\\") => {
            return refused("a network or device path has no folders to give access to one by one")
        }
        None => ("", root),
    };
    let mut parts = rest.split(['\\', '/']);
    let drive = parts.next().unwrap_or("");
    let letter = drive.strip_suffix(':').filter(|letter| {
        letter.len() == 1
            && letter
                .chars()
                .all(|character| character.is_ascii_alphabetic())
    });

    if letter.is_none() {
        return refused("not a path on a drive");
    }

    // A trailing separator ends the path; any other empty part (`C:\a\\b`) or a dot part is not a real path.
    let mut names: Vec<&str> = parts.collect();

    if names.last() == Some(&"") {
        names.pop();
    }

    if names
        .iter()
        .any(|name| name.is_empty() || *name == "." || *name == "..")
    {
        return refused("not the real path of a folder");
    }

    let mut found = vec![format!(r"{prefix}{drive}\")];
    let mut at = format!(r"{prefix}{drive}");

    // Every name but the last is an ancestor; the last is `root` itself.
    for name in names.iter().take(names.len().saturating_sub(1)) {
        at.push('\\');
        at.push_str(name);
        found.push(at.clone());
    }

    // The drive root alone has no ancestors.
    if names.is_empty() {
        found.clear();
    }

    Ok(found)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_folder_has_every_folder_above_it_from_the_drive_root_down() {
        assert_eq!(
            of(r"C:\Users\someone\AppData\Local\Temp\proj").unwrap(),
            [
                r"C:\",
                r"C:\Users",
                r"C:\Users\someone",
                r"C:\Users\someone\AppData",
                r"C:\Users\someone\AppData\Local",
                r"C:\Users\someone\AppData\Local\Temp",
            ]
        );
    }

    #[test]
    fn the_verbatim_form_keeps_its_prefix_in_every_answer() {
        assert_eq!(
            of(r"\\?\C:\Users\someone\proj").unwrap(),
            [r"\\?\C:\", r"\\?\C:\Users", r"\\?\C:\Users\someone"]
        );
    }

    #[test]
    fn a_folder_directly_on_a_drive_has_only_the_drive_root_above_it() {
        assert_eq!(of(r"D:\work").unwrap(), [r"D:\"]);
        assert_eq!(of(r"\\?\D:\work").unwrap(), [r"\\?\D:\"]);
    }

    #[test]
    fn a_drive_root_has_nothing_above_it() {
        assert!(of(r"C:\").unwrap().is_empty());
        assert!(of("C:").unwrap().is_empty());
        assert!(of(r"\\?\C:\").unwrap().is_empty());
    }

    #[test]
    fn a_trailing_separator_and_forward_slashes_do_not_change_the_answer() {
        assert_eq!(of(r"C:\a\b\").unwrap(), [r"C:\", r"C:\a"]);
        assert_eq!(of("C:/a/b").unwrap(), [r"C:\", r"C:\a"]);
    }

    #[test]
    fn the_spelling_of_the_names_is_kept() {
        assert_eq!(
            of(r"c:\Users\Some One\Proj").unwrap(),
            [r"c:\", r"c:\Users", r"c:\Users\Some One"]
        );
    }

    #[test]
    fn network_device_and_relative_paths_are_refused_with_the_path_in_the_message() {
        for refused in [
            r"\\server\share\proj",
            r"\\?\UNC\server\share\proj",
            r"\\.\C:\proj",
            r"\\?\GLOBALROOT\Device\x",
            r"\\?\Volume{1234}\proj",
            r"proj\sub",
            r"\proj",
            "",
            "1:\\a",
            r"CC:\a",
        ] {
            let error = of(refused).unwrap_err();

            assert!(error.starts_with(refused), "{refused}: {error}");
        }
    }

    #[test]
    fn a_network_path_says_so() {
        for network in [
            r"\\server\share\proj",
            r"\\?\UNC\server\share\proj",
            r"\\?\unc\server\share\proj",
        ] {
            assert!(of(network).unwrap_err().contains("network"), "{network}");
        }
    }

    #[test]
    fn dot_parts_and_empty_parts_are_not_a_real_path() {
        for odd in [r"C:\a\..\b", r"C:\a\.\b", r"C:\a\\b", r"C:\..\b"] {
            assert!(of(odd).is_err(), "{odd}");
        }
    }

    #[test]
    fn the_rights_are_attributes_traverse_and_synchronize_and_nothing_that_lists() {
        // FILE_LIST_DIRECTORY 0x1, FILE_ADD_FILE 0x2, FILE_ADD_SUBDIRECTORY 0x4, FILE_READ_EA 0x8, FILE_WRITE_EA 0x10,
        // FILE_DELETE_CHILD 0x40, FILE_WRITE_ATTRIBUTES 0x100, DELETE 0x10000, READ_CONTROL 0x20000, WRITE_DAC 0x40000,
        // WRITE_OWNER 0x80000: none of them.
        assert_eq!(RIGHTS, 0x0010_00A0);
        assert_eq!(RIGHTS & 0x000F_015F, 0);
    }
}
