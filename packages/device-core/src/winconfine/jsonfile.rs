//! The two small files the confinement keeps for undoing itself (the session's journal and the machine entry's record): written so a
//! crash leaves the old one or the new one, and read so that a file that is not ours, or of a format this build does not know, is an
//! error and never an empty file. One writer and one reader, so the two cannot drift apart.

use std::io::Write;
use std::path::Path;

use serde::de::DeserializeOwned;
use serde::Serialize;

/// A file that says which format it is in.
pub trait Versioned {
    fn version(&self) -> u32;
}

/// What each failure of [`read_versioned`] says, for the file it is reading.
pub struct Words {
    /// Said before the system's own error, when the file cannot be read.
    pub cannot_read: &'static str,
    /// Said when it is not the JSON this program writes.
    pub unreadable: &'static str,
    /// Said when it is of another version.
    pub unknown_format: &'static str,
}

/// Writes `bytes` beside `path`, syncs them, and renames them into place. (The file is synced; the directory entry is not, which
/// Windows has no call for.)
pub fn write_synced(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let temporary = path.with_extension("tmp");
    let mut file = std::fs::File::create(&temporary)?;

    file.write_all(bytes)?;
    file.sync_all()?;

    std::fs::rename(&temporary, path)
}

/// `value` as pretty JSON at `path`, written as [`write_synced`] does. `what` names the file in the error ("the record of the grant").
pub fn write_versioned<T: Serialize>(path: &Path, value: &T, what: &str) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(value).map_err(|error| error.to_string())?;

    write_synced(path, &bytes).map_err(|error| format!("{what} cannot be written: {error}"))
}

/// Removes the file at `path`; one that is not there counts as removed.
pub fn remove(path: &Path, what: &str) -> Result<(), String> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("{what} cannot be removed: {error}")),
    }
}

/// The file at `path` as `T`: `None` when there is none, an error when it cannot be read, is not JSON of `T`, or has a version other
/// than `current`.
pub fn read_versioned<T: DeserializeOwned + Versioned>(
    path: &Path,
    current: u32,
    words: &Words,
) -> Result<Option<T>, String> {
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("{}: {error}", words.cannot_read)),
    };
    let value: T = serde_json::from_slice(&bytes).map_err(|_| words.unreadable.to_owned())?;

    if value.version() != current {
        return Err(words.unknown_format.to_owned());
    }

    Ok(Some(value))
}

#[cfg(test)]
mod tests {
    use serde::{Deserialize, Serialize};

    use super::*;
    use crate::test_dir::TestDir;

    #[derive(Serialize, Deserialize, Debug, PartialEq)]
    struct Doc {
        version: u32,
        text: String,
    }

    impl Versioned for Doc {
        fn version(&self) -> u32 {
            self.version
        }
    }

    const WORDS: Words = Words {
        cannot_read: "cannot read",
        unreadable: "not ours",
        unknown_format: "other format",
    };

    #[test]
    fn a_written_file_reads_back_and_leaves_no_temporary_beside_it() {
        let dir = TestDir::new("winconfine-jsonfile");
        let path = dir.path().join("doc.json");
        let doc = Doc {
            version: 2,
            text: "one".into(),
        };

        write_synced(&path, &serde_json::to_vec(&doc).unwrap()).unwrap();
        write_synced(
            &path,
            &serde_json::to_vec(&Doc {
                text: "two".into(),
                ..doc
            })
            .unwrap(),
        )
        .unwrap();

        assert_eq!(
            read_versioned::<Doc>(&path, 2, &WORDS)
                .unwrap()
                .unwrap()
                .text,
            "two"
        );
        assert!(!path.with_extension("tmp").exists());
    }

    #[test]
    fn a_missing_file_is_none_and_one_that_is_not_ours_or_of_another_version_is_an_error() {
        let dir = TestDir::new("winconfine-jsonfile-bad");
        let path = dir.path().join("doc.json");

        assert_eq!(read_versioned::<Doc>(&path, 2, &WORDS), Ok(None));

        std::fs::write(&path, b"not json").unwrap();
        assert_eq!(
            read_versioned::<Doc>(&path, 2, &WORDS),
            Err("not ours".into())
        );

        std::fs::write(&path, br#"{"version":1,"text":"x"}"#).unwrap();
        assert_eq!(
            read_versioned::<Doc>(&path, 2, &WORDS),
            Err("other format".into())
        );

        // A folder where the file should be cannot be read, and says so before the system's own words.
        std::fs::remove_file(&path).unwrap();
        std::fs::create_dir(&path).unwrap();
        assert!(read_versioned::<Doc>(&path, 2, &WORDS)
            .unwrap_err()
            .starts_with("cannot read: "));
    }
}
