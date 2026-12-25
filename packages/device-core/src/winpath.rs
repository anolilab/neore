//! What a path the model wrote may say on Windows, judged on its text before anything resolves it.
//!
//! Windows reads names in ways a Unix path does not, and every one of them can turn a harmless-looking name into another
//! file: `file.txt:stream` is an alternate data stream (a second, invisible body of the same file, and `.git::$INDEX_ALLOCATION`
//! names the folder), `config.` and `config ` are `config` (the system drops the trailing dot and space, so a name-based
//! protection of `config` is missed), `NUL`, `CON`, `COM1` and `LPT1`, with or without an extension, are devices, `C:file`
//! is relative to a per-drive current folder nobody here set, and `\\server\share` makes the system connect to another
//! machine, with the person's credentials, just to resolve the path. None of these is a name the agent needs, so the first-party
//! agent's tools refuse them by text ([`refuse`], for every one of the five tools, before any resolve), and the checks that
//! need the disk (a junction, a hard link, the real path of the open handle) stay in `fs.rs`.
//!
//! The functions read Windows syntax from a string and touch no disk, so their tests run on every platform; only
//! [`long_path`] (8.3 short names) is Windows only. The chat-side tools do not call this: their behaviour is unchanged.

/// The names the system treats as devices in every folder, with or without an extension (`NUL.txt` is `NUL`).
const RESERVED: &[&str] = &[
    "CON",
    "PRN",
    "AUX",
    "NUL",
    "COM1",
    "COM2",
    "COM3",
    "COM4",
    "COM5",
    "COM6",
    "COM7",
    "COM8",
    "COM9",
    "LPT1",
    "LPT2",
    "LPT3",
    "LPT4",
    "LPT5",
    "LPT6",
    "LPT7",
    "LPT8",
    "LPT9",
    "CONIN$",
    "CONOUT$",
    "COM\u{b9}",
    "COM\u{b2}",
    "COM\u{b3}",
    "LPT\u{b9}",
    "LPT\u{b2}",
    "LPT\u{b3}",
];

/// Whether `name` (one component) is a reserved device name: its stem, the part before the first dot with trailing spaces
/// dropped, compared without regard to case.
fn is_device_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or("").trim_end_matches(' ');

    let stem = stem.to_uppercase();

    RESERVED.iter().any(|reserved| *reserved == stem)
}

/// Why `raw` may not be used as a path on Windows, or `Ok` when its text is acceptable. Acceptable is not allowed: it is
/// still resolved and confined to the approved folders afterwards.
pub fn refuse(raw: &str) -> Result<(), String> {
    if raw.contains('\0') {
        return Err("invalid path".into());
    }

    let normalised = raw.replace('/', "\\");
    let mut rest = normalised.as_str();

    if let Some(after) = rest.strip_prefix("\\\\") {
        // `\\?\C:\…` names a drive without the system's cleanup of the name; any other form of `\\` is a device (`\\.\`,
        // `\\?\GLOBALROOT`, `\\?\Volume{…}`) or another machine (`\\server\share`, `\\?\UNC\…`).
        match after.strip_prefix("?\\") {
            Some(verbatim) if drive_prefix(verbatim).is_some() => rest = verbatim,
            _ => {
                return Err(format!(
                "{raw}: network and device paths are not used here; give a path on a local drive"
            ))
            }
        }
    }

    if let Some(after) = drive_prefix(rest) {
        rest = after;
    } else if rest.as_bytes().get(1) == Some(&b':') && rest.as_bytes()[0].is_ascii_alphabetic() {
        return Err(format!(
            "{raw}: a drive letter without a folder (like C:name) depends on a current folder per drive; write the whole path"
        ));
    }

    for name in rest.split('\\').filter(|name| !name.is_empty()) {
        if name == "." || name == ".." {
            continue;
        }

        if name.contains(':') {
            return Err(format!(
                "{raw}: a colon in a name is an alternate data stream or a device on Windows"
            ));
        }

        if name
            .chars()
            .any(|c| c.is_control() || matches!(c, '<' | '>' | '"' | '|' | '?' | '*'))
        {
            return Err(format!(
                "{raw}: a name may not hold a control character or any of < > \" | ? *"
            ));
        }

        if name.ends_with('.') || name.ends_with(' ') {
            return Err(format!(
                "{raw}: Windows drops a trailing dot or space, so this would name another file"
            ));
        }

        if is_device_name(name) {
            return Err(format!(
                "{raw}: {name} is a reserved device name on Windows (CON, PRN, AUX, NUL, COM1 to COM9, LPT1 to LPT9), whatever its extension"
            ));
        }
    }

    Ok(())
}

/// The rest of `text` after a leading drive (`C:` followed by a separator or the end), if it has one.
fn drive_prefix(text: &str) -> Option<&str> {
    let bytes = text.as_bytes();

    (bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':')
        .then(|| &text[2..])
        .filter(|after| after.is_empty() || after.starts_with('\\'))
}

/// The text of a verbatim path (`\\?\C:\x`, what `canonicalize` returns on Windows) as the ordinary path programs expect
/// (`C:\x`), when that names the same file: a drive path that is short enough and has no name the system would rewrite.
/// Many programs (`cmd.exe`, git, node) do not take a verbatim folder as their current folder, so this is what a child's
/// working directory is made from. Anything else comes back unchanged.
pub fn strip_verbatim(text: &str) -> String {
    const LIMIT: usize = 240;

    if let Some(unc) = text.strip_prefix("\\\\?\\UNC\\") {
        return format!("\\\\{unc}");
    }

    match text.strip_prefix("\\\\?\\") {
        Some(rest)
            if drive_prefix(rest).is_some()
                && rest.len() <= LIMIT
                && !rest.contains('/')
                && !rest.split('\\').any(|name| {
                    name != "." && name != ".." && (name.ends_with('.') || name.ends_with(' '))
                }) =>
        {
            rest.to_owned()
        }
        _ => text.to_owned(),
    }
}

/// [`strip_verbatim`] of a path; a path that is not text is returned as it is.
pub fn plain(path: &std::path::Path) -> std::path::PathBuf {
    match path.to_str() {
        Some(text) if cfg!(windows) => std::path::PathBuf::from(strip_verbatim(text)),
        _ => path.to_path_buf(),
    }
}

/// A folder setting the system keeps unexpanded (`%SystemDrive%\Users`, a registry value of the kind `REG_EXPAND_SZ`), with
/// `%SystemDrive%` replaced by `drive` (`C:`, from the system's own record of where Windows is) and **nothing else expanded**: the
/// system expands any variable from the process's own environment, which a process of the same user can set, and a command that runs
/// with an administrator's rights must not take its folders from there. Another variable, or a result that is not a drive path, is an
/// error. Plain text work, so it is the same on every platform.
pub fn expand_system_drive(raw: &str, drive: &str) -> Result<String, String> {
    const VARIABLE: &str = "%systemdrive%";

    let mut text = String::with_capacity(raw.len() + drive.len());
    let mut rest = raw;

    while let Some(at) = rest.to_ascii_lowercase().find(VARIABLE) {
        text.push_str(&rest[..at]);
        text.push_str(drive);

        rest = &rest[at + VARIABLE.len()..];
    }

    text.push_str(rest);

    if text.contains('%') || drive_prefix(&text).is_none() || !text.contains('\\') {
        return Err(format!(
            "the setting {raw} is not a plain folder on a drive"
        ));
    }

    Ok(text)
}

/// The names of a folder's text, lower case, in the plain form, whatever its separators: how two spellings of one folder compare (the
/// system's file names do not differ by case, and `canonicalize` gives the verbatim form where the person's own text has the plain
/// one). Plain text work, so it is the same on every platform.
fn names(path: &std::path::Path) -> Vec<String> {
    strip_verbatim(&path.to_string_lossy())
        .replace('/', "\\")
        .to_lowercase()
        .split('\\')
        .filter(|name| !name.is_empty())
        .map(str::to_owned)
        .collect()
}

/// Whether two paths name the same folder as text (case, separators, a trailing separator and a verbatim prefix aside).
pub fn same(a: &std::path::Path, b: &std::path::Path) -> bool {
    names(a) == names(b)
}

/// Whether `path` is `root` or lies inside it, compared as [`same`] does, by whole names.
pub fn inside(root: &std::path::Path, path: &std::path::Path) -> bool {
    let (root, path) = (names(root), names(path));

    path.starts_with(&root)
}

/// `path` with every existing part spelled in full: an 8.3 short name (`PROGRA~1`) becomes its long one, through
/// `GetLongPathNameW`, so a name-based rule (protected paths, secret-looking files) sees the real name. The part that
/// does not exist yet (the file about to be created) is kept as written. A path the system cannot expand is returned as it
/// came.
#[cfg(windows)]
pub fn long_path(path: &std::path::Path) -> std::path::PathBuf {
    use std::ffi::OsString;
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use std::path::PathBuf;

    use windows_sys::Win32::Storage::FileSystem::GetLongPathNameW;

    fn long(existing: &std::path::Path) -> Option<PathBuf> {
        let wide: Vec<u16> = existing.as_os_str().encode_wide().chain([0]).collect();
        let mut buffer = vec![0u16; 1024];

        loop {
            // SAFETY: a NUL-terminated string, and a buffer whose length is passed with it.
            let length = unsafe {
                GetLongPathNameW(wide.as_ptr(), buffer.as_mut_ptr(), buffer.len() as u32)
            } as usize;

            if length == 0 {
                return None;
            }

            if length < buffer.len() {
                return Some(PathBuf::from(OsString::from_wide(&buffer[..length])));
            }

            buffer.resize(length + 1, 0);
        }
    }

    // The longest prefix that exists, then the names after it as written.
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    let mut head = path.to_path_buf();

    while !head.exists() {
        match (head.file_name().map(ToOwned::to_owned), head.parent()) {
            (Some(name), Some(parent)) => {
                tail.push(name);
                head = parent.to_path_buf();
            }
            _ => return path.to_path_buf(),
        }
    }

    let mut out = long(&head).unwrap_or(head);

    for name in tail.into_iter().rev() {
        out.push(name);
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `(text of a path the model wrote, refused)`: every kind of Windows name the module is for, and the ordinary ones that
    /// must still work.
    const TABLE: &[(&str, bool)] = &[
        // ordinary
        ("src/main.rs", false),
        (r"src\main.rs", false),
        ("a b/c d.txt", false),
        ("..", false),
        ("../sibling/file", false),
        ("./here", false),
        ("", false),
        (r"C:\work\proj\file.txt", false),
        ("C:/work/proj/file.txt", false),
        (r"c:\work", false),
        (r"\\?\C:\work\proj\file.txt", false),
        ("file.name.with.dots.txt", false),
        (".gitignore", false),
        (".env", false),
        ("CONSOLE.txt", false),
        ("COM10", false),
        ("nullable", false),
        ("PROGRA~1/tool.exe", false),
        // an alternate data stream, and the folder-stream spelling
        ("file.txt:stream", true),
        (r"C:\work\file.txt:hidden", true),
        ("config::$DATA", true),
        (".git::$INDEX_ALLOCATION", true),
        (".git/config:x", true),
        ("dir:stream/file", true),
        // a trailing dot or space
        ("config.", true),
        ("config ", true),
        (r".git\hooks.", true),
        (".git. ", true),
        ("folder /file", true),
        ("a./b", true),
        // reserved device names, with and without an extension, in any case, in any folder
        ("NUL", true),
        ("nul", true),
        ("NUL.txt", true),
        ("sub/CON", true),
        ("sub/con.log", true),
        ("PRN", true),
        ("aux.c", true),
        ("COM1", true),
        ("com9.txt", true),
        ("LPT1", true),
        ("lpt9.x", true),
        ("CONIN$", true),
        ("CONOUT$", true),
        ("NUL .txt", true),
        ("COM\u{b9}", true),
        // another machine, a device namespace, a drive without a folder
        (r"\\server\share\file", true),
        ("//server/share/file", true),
        (r"\\?\UNC\server\share\file", true),
        (r"\\.\pipe\name", true),
        (r"\\.\C:\work", true),
        (r"\\?\GLOBALROOT\Device\HarddiskVolume1\x", true),
        (r"\\?\Volume{01234567-89ab-cdef-0123-456789abcdef}\x", true),
        (r"C:file.txt", true),
        ("D:", false),
        // characters a name cannot hold
        ("a?b", true),
        ("a*b", true),
        ("a<b", true),
        ("a|b", true),
        ("a\"b", true),
        ("a\u{1}b", true),
        ("a\0b", true),
    ];

    #[test]
    fn the_table_of_windows_path_texts_is_judged_as_written() {
        for (input, refused) in TABLE {
            let verdict = refuse(input);

            assert_eq!(
                verdict.is_err(),
                *refused,
                "{input:?} should be {} but was {verdict:?}",
                if *refused { "refused" } else { "accepted" }
            );
        }
    }

    #[test]
    fn a_verbatim_path_becomes_the_ordinary_one_only_when_that_names_the_same_file() {
        for (input, plain) in [
            (r"\\?\C:\work\proj", r"C:\work\proj"),
            (r"\\?\c:\", r"c:\"),
            (r"\\?\UNC\server\share\x", r"\\server\share\x"),
            // Nothing to strip.
            (r"C:\work", r"C:\work"),
            ("/unix/path", "/unix/path"),
            // A name the system would rewrite stays verbatim, and so does a path that is too long for the ordinary form.
            (r"\\?\C:\work\trailing.\x", r"\\?\C:\work\trailing.\x"),
            (r"\\?\C:\work\space \x", r"\\?\C:\work\space \x"),
            (r"\\?\Volume{1}\x", r"\\?\Volume{1}\x"),
            (r"\\?\GLOBALROOT\x", r"\\?\GLOBALROOT\x"),
        ] {
            assert_eq!(strip_verbatim(input), plain, "{input}");
        }

        let long = format!(r"\\?\C:\{}", "a\\".repeat(130));

        assert_eq!(strip_verbatim(&long), long);
    }

    #[test]
    fn a_refusal_says_why_without_quoting_more_than_the_path() {
        for input in ["NUL.txt", "file:stream", "config.", r"\\host\s", "C:rel"] {
            let reason = refuse(input).unwrap_err();

            assert!(reason.starts_with(input), "{reason}");
            assert!(reason.len() < 260, "{reason}");
        }
    }

    #[test]
    fn two_spellings_of_a_folder_are_the_same_and_a_name_that_only_starts_alike_is_not_inside() {
        use std::path::Path;

        assert!(same(Path::new(r"C:\Users"), Path::new(r"c:\users\")));
        assert!(same(Path::new(r"\\?\C:\Users"), Path::new("C:/Users")));
        assert!(!same(Path::new(r"C:\Users"), Path::new(r"C:\Users\x")));

        assert!(inside(
            Path::new(r"C:\Users"),
            Path::new(r"\\?\c:\users\x\y")
        ));
        assert!(inside(Path::new(r"C:\Users"), Path::new(r"C:\Users")));
        assert!(!inside(Path::new(r"C:\Users\x"), Path::new(r"C:\Users")));
        assert!(!inside(
            Path::new(r"C:\Users"),
            Path::new(r"C:\UsersExtra\x")
        ));
        assert!(!inside(Path::new(r"C:\Users"), Path::new(r"D:\Users\x")));
    }

    #[test]
    fn only_the_system_drive_is_expanded_in_a_folder_setting() {
        assert_eq!(
            expand_system_drive(r"%SystemDrive%\Users", "C:").unwrap(),
            r"C:\Users"
        );
        assert_eq!(
            expand_system_drive(r"%systemdrive%\ProgramData", "D:").unwrap(),
            r"D:\ProgramData"
        );
        // A relocated folder with no variable in it stays as it is.
        assert_eq!(
            expand_system_drive(r"E:\Profiles", "C:").unwrap(),
            r"E:\Profiles"
        );

        // Any other variable would be expanded from the process's own environment: refused.
        for refused in [
            r"%USERPROFILE%\..",
            r"%SystemDrive%\%OTHER%",
            r"%SystemRoot%\Users",
            r"Users",
            r"%SystemDrive%",
            "",
        ] {
            assert!(expand_system_drive(refused, "C:").is_err(), "{refused}");
        }
    }
}
