//! Where OpenCode keeps what is read: its databases, and the JSON files of the versions before there were any, `storage/message/<session>/<message>.json` and
//! `storage/session/<project>/<session>.json`. Beside them lie its logs, snapshots and tools, which nobody asked for.

use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use super::super::merge::Agent;
use super::super::walk::{Folders, Found, LogFile, Search};
use super::super::{Stop, Stopped};

const STORAGE: &str = "storage";
const MESSAGES: &str = "message";
const SESSIONS: &str = "session";

fn is_database(name: &str) -> bool {
    name == "opencode.db" || (name.starts_with("opencode-") && name.ends_with(".db"))
}

/// Whether one of the JSON files is a session.
pub(in super::super) fn is_of_session(file: &LogFile) -> bool {
    file.folders().nth(1) == Some(SESSIONS)
}

/// Adds what is in OpenCode's folders, and the databases a person set, to `found`.
pub(in super::super) fn find(
    folders: &Folders,
    found: &mut Found,
    stop: &Stop,
) -> Result<(), Stopped> {
    // Where links by a database's name lead. They are not followed, and are unread unless the database is read under its own name.
    let mut linked = Vec::new();

    for folder in &folders.opencode {
        let Some(root) = found.root(folder) else {
            continue;
        };
        let entries = found.list(&root, &root);

        for (name, _, _) in entries.iter().filter(|(name, _, _)| is_database(name)) {
            database(&root, root.join(name), found, &mut linked);
        }

        if let Some((_, kind, _)) = entries.iter().find(|(name, _, _)| name == STORAGE) {
            files(&root, kind, found, stop)?;
        }
    }

    for path in &folders.opencode_databases {
        if let Some((folder, name)) = path.parent().zip(path.file_name()) {
            match std::fs::canonicalize(folder) {
                Ok(root) => database(&root, root.join(name), found, &mut linked),
                Err(error) => {
                    found.unread_databases += u64::from(error.kind() != ErrorKind::NotFound);
                }
            }
        }
    }

    let is_read = |real: &Option<PathBuf>| {
        real.as_ref()
            .is_some_and(|real| found.databases.iter().any(|known| known.path == *real))
    };

    found.unread_databases += linked.iter().filter(|real| !is_read(real)).count() as u64;

    Ok(())
}

/// Notes the database at `path`, below the real path `root`, if there is one.
fn database(root: &Path, path: PathBuf, found: &mut Found, linked: &mut Vec<Option<PathBuf>>) {
    if found.databases.iter().any(|known| known.path == path) {
        return;
    }

    match std::fs::symlink_metadata(&path) {
        Ok(metadata) if metadata.is_file() => found.databases.push(LogFile {
            agent: Agent::OpenCode,
            compressed: false,
            path,
            root: root.to_owned(),
            size: metadata.len(),
        }),
        Ok(metadata) if metadata.is_symlink() => linked.push(std::fs::canonicalize(&path).ok()),
        Ok(_) => {}
        Err(error) => found.unread_databases += u64::from(error.kind() != ErrorKind::NotFound),
    }
}

/// Notes the JSON files. `kind` is what lies at `storage`.
fn files(root: &Path, kind: &str, found: &mut Found, stop: &Stop) -> Result<(), Stopped> {
    let storage = root.join(STORAGE);
    let search = Search {
        agent: Agent::OpenCode,
        ending: ".json",
        root,
        stop,
    };

    if kind == "symlink" {
        found.unread += u64::from(search.may_hide_logs(&storage, STORAGE));
    }

    if kind != "dir" {
        return Ok(());
    }

    for (name, kind, _) in found.list(root, &storage) {
        if name != MESSAGES && name != SESSIONS {
            continue;
        }

        let folder = storage.join(&name);

        match kind {
            "dir" => search.walk(&folder, 2, found)?,
            "symlink" => found.unread += u64::from(search.may_hide_logs(&folder, &name)),
            _ => {}
        }
    }

    Ok(())
}
