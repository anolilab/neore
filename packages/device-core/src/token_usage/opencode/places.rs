//! Where OpenCode keeps what is read: its databases, and the JSON files of the versions before there were any, `storage/message/<session>/<message>.json` and
//! `storage/session/<project>/<session>.json`. Beside them lie its logs, snapshots and tools, which nobody asked for.

use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use super::super::merge::Agent;
use super::super::walk::{self, Folders, Found, LogFile, Search};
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
    let mut roots: Vec<PathBuf> = Vec::new();

    for folder in &folders.opencode {
        match std::fs::canonicalize(folder) {
            Ok(root) if roots.contains(&root) => {}
            Ok(root) => roots.push(root),
            // It may hold a database.
            Err(error) => {
                found.unread_databases += u64::from(error.kind() != ErrorKind::NotFound);
            }
        }
    }

    // The folders of the JSON files, each with its root, and the links by their names.
    let mut storages = Vec::new();
    let mut links = Vec::new();

    for root in &roots {
        for (name, kind) in listed(root, root, found) {
            match kind {
                _ if is_database(&name) => database(root, root.join(name), found, &mut linked),
                "dir" if name == STORAGE => storages.push((root.as_path(), root.join(name))),
                "symlink" if name == STORAGE => links.push(root.join(name)),
                _ => {}
            }
        }
    }

    files(&storages, links, found, stop)?;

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

/// Notes the JSON files in `storages`, each with its root. `links` lead elsewhere under the name of one.
fn files(
    storages: &[(&Path, PathBuf)],
    mut links: Vec<PathBuf>,
    found: &mut Found,
    stop: &Stop,
) -> Result<(), Stopped> {
    let mut stores = Vec::new();

    for (root, storage) in storages {
        for (name, kind) in listed(root, storage, found) {
            match kind {
                _ if name != MESSAGES && name != SESSIONS => {}
                "dir" => stores.push((*root, storage.join(name))),
                "symlink" => links.push(storage.join(name)),
                _ => {}
            }
        }
    }

    let searched: Vec<PathBuf> = stores.iter().map(|(_, store)| store.clone()).collect();
    // Below `storage` nothing but those is of use.
    let is_searched = |real: &Path| {
        searched.iter().any(|store| real.starts_with(store))
            || storages.iter().any(|(_, storage)| real == storage)
    };
    let may_hide_files = |link: &PathBuf| {
        std::fs::canonicalize(link).is_ok_and(|real| real.is_dir() && !is_searched(&real))
    };

    found.unread += links.iter().filter(|link| may_hide_files(link)).count() as u64;

    for (root, store) in &stores {
        let search = Search {
            agent: Agent::OpenCode,
            ending: ".json",
            root,
            searched: &searched,
            stop,
        };

        search.walk(store, 2, found)?;
    }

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

/// The names and kinds in one of OpenCode's own folders. What is in one that cannot be listed whole would be missing from every day, as with a database.
fn listed(root: &Path, folder: &Path, found: &mut Found) -> Vec<(String, &'static str)> {
    let (entries, is_all) = walk::list(root, folder);

    found.unread_databases += u64::from(!is_all);
    entries
        .into_iter()
        .map(|(name, kind, _)| (name, kind))
        .collect()
}
