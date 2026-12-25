//! What a path-based rule cannot see through, found by walking an approved folder: **every file with more than one name**
//! and **every reparse point** (a junction or a symbolic link).
//!
//! The process container's file rule is made of paths. A file inside an approved folder that is a second name for a file
//! outside it (a hard link made before the folder was approved) is opened through the inside path with the inside folder's
//! rights, and a link to an outside folder is the same thing for a whole tree. The measured closure is to put each such path
//! on the container's deny list, built by this walk. Tier B's grant skips the same objects (`journal.rs`).
//!
//! The walk is generic over [`Tree`], so the logic runs here against a fake and a temp tree on every platform, and against
//! the real file system (`win.rs`) on Windows.
//!
//! **Cost and bounds.** Measured on a tree of 6,000 files: 122 ms (x64) and 203 ms (arm64). It is made again before each
//! command, since a link can appear between two commands. A tree of many thousands of files makes every command slower, and
//! a package store made of hard links (every file in a pnpm `node_modules` has two names) makes the deny list as long as the
//! tree. So both are bounded, and **over a bound the command is refused, never run without the list** ([`Bounds`]).

use std::path::{Path, PathBuf};

/// Which object a path named when it was looked at: the volume's serial number and the object's index on it. Two names for one
/// file share it; a file that was deleted and one made in its place, or two whose names were swapped, do not.
pub type Identity = (u64, u64);

/// What a walk needs to know of one object, read without following a link.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Facts {
    pub dir: bool,
    /// A junction or a symbolic link (anything with a reparse tag).
    pub reparse: bool,
    /// The number of names the object has; meaningful for a file.
    pub links: u32,
    pub identity: Identity,
}

impl Facts {
    /// Why a rule made of paths cannot see through this object, or `None` when it can: a link to another place, or a file with
    /// more than one name (the walk sees the count, not where the other names are, so a name inside the folder for a file that also
    /// lives outside it looks the same as two names inside). **The one statement of the rule**: the deny list of Tier A, the grant of
    /// Tier B and the journal's checks all ask it.
    pub fn hidden_from_path_rules(&self) -> Option<String> {
        if self.reparse {
            Some("a link to another place".into())
        } else if !self.dir && self.links > 1 {
            Some(format!("a file with {} names", self.links))
        } else {
            None
        }
    }
}

/// A tree to walk: the facts of an object and the names under a folder.
pub trait Tree {
    /// The object itself, a link not followed.
    fn facts(&self, path: &Path) -> Result<Facts, String>;
    /// The objects directly under a folder.
    fn children(&self, path: &Path) -> Result<Vec<PathBuf>, String>;
}

/// How much a walk may do before the command is refused.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Bounds {
    /// Objects looked at, over every approved folder.
    pub entries: usize,
    /// Paths on the deny list.
    pub denied: usize,
}

/// The bounds of a command's walk: about 3 seconds of walking at the measured speed, and a specification of a few
/// megabytes. Chosen, not measured; the document names them.
pub const COMMAND_BOUNDS: Bounds = Bounds {
    entries: 100_000,
    denied: 20_000,
};

/// A path left off the grant or put on the deny list, and why.
pub type Reason = (PathBuf, String);

/// What the walk of one approved folder found.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Found {
    pub denied: Vec<Reason>,
    pub visited: usize,
}

impl Found {
    /// The folders of `root` to make **read-only** for a command, so no name on the way to a denied path can change.
    ///
    /// The deny list holds the names a link had before the command, and a command in a read-write folder can rename a folder that
    /// merely *contains* a denied file (or move it, or delete it and make a junction in its place) and then reach the linked file
    /// through the new path: the container's rule is made of paths (measured: a rename of the folder gets through). So every
    /// direct child of `root` that holds a denied path, at any depth, is returned; renaming it, or anything on the way to the
    /// denied file, is then a write and is refused, and the denied names can no longer change. What is denied **directly in
    /// `root`** (a linked file, or a link, at the top) is not returned: its path cannot be changed by renaming an ancestor, since
    /// the ancestor is the approved folder itself.
    pub fn read_only_folders(&self, root: &Path) -> Vec<PathBuf> {
        let tops: std::collections::BTreeSet<PathBuf> = self
            .denied
            .iter()
            .filter_map(|(path, _)| {
                let mut parts = path.strip_prefix(root).ok()?.components();
                let top = parts.next()?;

                // A path directly under the root has no folder of its own on the way to it.
                parts.next()?;

                Some(root.join(top))
            })
            .collect();

        tops.into_iter().collect()
    }
}

/// Walks `root` (a link at the root is denied, not entered) and lists what a path rule cannot see through. An object whose
/// facts cannot be read, or a folder that cannot be listed, is denied too: not being able to look is not a reason to allow.
/// `already` is how many objects earlier folders of the same command have used up.
pub fn names(
    tree: &dyn Tree,
    root: &Path,
    bounds: Bounds,
    already: usize,
) -> Result<Found, String> {
    let mut found = Found::default();
    let mut pending = vec![root.to_path_buf()];

    while let Some(path) = pending.pop() {
        found.visited += 1;

        if already + found.visited > bounds.entries {
            return Err(format!(
                "the approved folders hold more than {} files and folders, too many to check for links on every command",
                bounds.entries
            ));
        }

        let facts = match tree.facts(&path) {
            Ok(facts) => facts,
            Err(error) => {
                found
                    .denied
                    .push((path, format!("could not be checked: {error}")));

                continue;
            }
        };

        if let Some(why) = facts.hidden_from_path_rules() {
            found.denied.push((path, why));
        } else if facts.dir {
            match tree.children(&path) {
                Ok(children) => pending.extend(children),
                Err(error) => found
                    .denied
                    .push((path, format!("could not be listed: {error}"))),
            }
        }

        if found.denied.len() > bounds.denied {
            return Err(format!(
                "more than {} files in the approved folders have several names or are links, too many to deny one by one",
                bounds.denied
            ));
        }
    }

    Ok(found)
}

/// The real file system through the standard library, where it can tell the number of names (Unix). It exists so the walk's
/// tests run on a real folder on the platforms that have no Windows API; Windows has its own ([`super::win::Disk`]).
#[cfg(all(unix, test))]
pub struct Disk;

#[cfg(all(unix, test))]
impl Tree for Disk {
    fn facts(&self, path: &Path) -> Result<Facts, String> {
        use std::os::unix::fs::MetadataExt;

        let meta = std::fs::symlink_metadata(path).map_err(|error| error.to_string())?;

        Ok(Facts {
            dir: meta.is_dir(),
            reparse: meta.file_type().is_symlink(),
            links: meta.nlink() as u32,
            identity: (meta.dev(), meta.ino()),
        })
    }

    fn children(&self, path: &Path) -> Result<Vec<PathBuf>, String> {
        std::fs::read_dir(path)
            .map_err(|error| error.to_string())?
            .map(|entry| {
                entry
                    .map(|entry| entry.path())
                    .map_err(|error| error.to_string())
            })
            .collect()
    }
}

#[cfg(test)]
pub mod fake {
    //! An in-memory tree, for the walk's and the journal's tests.

    use std::cell::{Cell, RefCell};
    use std::collections::BTreeMap;

    use super::*;

    #[derive(Clone, Debug)]
    pub struct Node {
        pub facts: Facts,
        pub dacl: String,
    }

    #[derive(Default)]
    pub struct Memory {
        pub nodes: RefCell<BTreeMap<PathBuf, Node>>,
        /// Paths whose facts or listing cannot be read.
        pub unreadable: RefCell<Vec<PathBuf>>,
        /// The next object index: every object made here is a different object.
        next: Cell<u64>,
    }

    impl Memory {
        pub fn dir(&self, path: &str, dacl: &str) {
            self.add(
                path,
                Facts {
                    dir: true,
                    reparse: false,
                    links: 1,
                    identity: self.fresh(),
                },
                dacl,
            );
        }

        pub fn file(&self, path: &str, links: u32, dacl: &str) {
            self.add(
                path,
                Facts {
                    dir: false,
                    reparse: false,
                    links,
                    identity: self.fresh(),
                },
                dacl,
            );
        }

        pub fn link(&self, path: &str, dacl: &str) {
            self.add(
                path,
                Facts {
                    dir: true,
                    reparse: true,
                    links: 1,
                    identity: self.fresh(),
                },
                dacl,
            );
        }

        /// A file at a path that need not be text (a name with unpaired halves or bytes that are not UTF-8).
        pub fn file_at(&self, path: PathBuf, links: u32, dacl: &str) {
            self.nodes.borrow_mut().insert(
                path,
                Node {
                    facts: Facts {
                        dir: false,
                        reparse: false,
                        links,
                        identity: self.fresh(),
                    },
                    dacl: dacl.to_owned(),
                },
            );
        }

        pub fn dir_at(&self, path: PathBuf, dacl: &str) {
            self.nodes.borrow_mut().insert(
                path,
                Node {
                    facts: Facts {
                        dir: true,
                        reparse: false,
                        links: 1,
                        identity: self.fresh(),
                    },
                    dacl: dacl.to_owned(),
                },
            );
        }

        fn fresh(&self) -> Identity {
            self.next.set(self.next.get() + 1);

            (1, self.next.get())
        }

        fn add(&self, path: &str, facts: Facts, dacl: &str) {
            self.nodes.borrow_mut().insert(
                PathBuf::from(path),
                Node {
                    facts,
                    dacl: dacl.to_owned(),
                },
            );
        }
    }

    impl Tree for Memory {
        fn facts(&self, path: &Path) -> Result<Facts, String> {
            if self.unreadable.borrow().iter().any(|p| p == path) {
                return Err("access denied".into());
            }

            self.nodes
                .borrow()
                .get(path)
                .map(|node| node.facts)
                .ok_or_else(|| "not found".into())
        }

        fn children(&self, path: &Path) -> Result<Vec<PathBuf>, String> {
            if self.unreadable.borrow().iter().any(|p| p == path) {
                return Err("access denied".into());
            }

            Ok(self
                .nodes
                .borrow()
                .keys()
                .filter(|candidate| candidate.parent() == Some(path))
                .cloned()
                .collect())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::fake::Memory;
    use super::*;

    const BIG: Bounds = Bounds {
        entries: 1000,
        denied: 100,
    };

    fn tree() -> Memory {
        let tree = Memory::default();

        tree.dir("/r", "D:(A;;FA;;;SY)");
        tree.file("/r/plain.txt", 1, "D:(A;;FA;;;SY)");
        tree.file("/r/linked.txt", 2, "D:(A;;FA;;;SY)");
        tree.dir("/r/sub", "D:(A;;FA;;;SY)");
        tree.file("/r/sub/deep.txt", 1, "D:(A;;FA;;;SY)");
        tree.file("/r/sub/store.bin", 35, "D:(A;;FA;;;SY)");
        tree.link("/r/junction", "D:(A;;FA;;;SY)");
        // What lies behind the link is never visited.
        tree.file("/r/junction/behind.txt", 1, "D:(A;;FA;;;SY)");
        tree
    }

    fn denied(found: &Found) -> Vec<String> {
        let mut paths: Vec<String> = found
            .denied
            .iter()
            .map(|(path, _)| path.to_string_lossy().into_owned())
            .collect();

        paths.sort();
        paths
    }

    #[test]
    fn a_file_with_several_names_and_a_link_are_denied_and_nothing_else() {
        let found = names(&tree(), Path::new("/r"), BIG, 0).unwrap();

        assert_eq!(
            denied(&found),
            ["/r/junction", "/r/linked.txt", "/r/sub/store.bin"]
        );
    }

    #[test]
    fn a_link_is_not_entered_so_what_lies_behind_it_is_not_counted() {
        let found = names(&tree(), Path::new("/r"), BIG, 0).unwrap();

        // /r, plain, linked, sub, deep, store, junction: seven, and not behind.txt.
        assert_eq!(found.visited, 7);
    }

    #[test]
    fn the_folders_that_hold_a_denied_path_at_any_depth_are_the_ones_made_read_only() {
        let tree = Memory::default();

        tree.dir("/r", "D:(A;;FA;;;SY)");
        tree.file("/r/top-link.txt", 2, "D:(A;;FA;;;SY)");
        tree.link("/r/top-junction", "D:(A;;FA;;;SY)");
        tree.file("/r/plain.txt", 1, "D:(A;;FA;;;SY)");
        tree.dir("/r/clean", "D:(A;;FA;;;SY)");
        tree.file("/r/clean/file.txt", 1, "D:(A;;FA;;;SY)");
        tree.dir("/r/node_modules", "D:(A;;FA;;;SY)");
        tree.file("/r/node_modules/a.js", 3, "D:(A;;FA;;;SY)");
        tree.dir("/r/node_modules/deep", "D:(A;;FA;;;SY)");
        tree.dir("/r/node_modules/deep/deeper", "D:(A;;FA;;;SY)");
        tree.file("/r/node_modules/deep/deeper/b.js", 2, "D:(A;;FA;;;SY)");
        tree.dir("/r/linked-below", "D:(A;;FA;;;SY)");
        tree.link("/r/linked-below/x", "D:(A;;FA;;;SY)");

        let found = names(&tree, Path::new("/r"), BIG, 0).unwrap();

        // `node_modules` holds two (once as its child, once deep); `linked-below` holds a link; `clean` holds none, and what is
        // denied directly in the root (a linked file, a junction) is not a folder to freeze.
        assert_eq!(
            found.read_only_folders(Path::new("/r")),
            [
                PathBuf::from("/r/linked-below"),
                PathBuf::from("/r/node_modules")
            ]
        );
    }

    #[test]
    fn nothing_is_made_read_only_where_nothing_is_denied_or_only_the_root_holds_it() {
        let tree = Memory::default();

        tree.dir("/r", "D:(A;;FA;;;SY)");
        tree.file("/r/a.txt", 1, "D:(A;;FA;;;SY)");
        tree.dir("/r/sub", "D:(A;;FA;;;SY)");

        assert!(names(&tree, Path::new("/r"), BIG, 0)
            .unwrap()
            .read_only_folders(Path::new("/r"))
            .is_empty());

        tree.file("/r/linked.txt", 2, "D:(A;;FA;;;SY)");

        let found = names(&tree, Path::new("/r"), BIG, 0).unwrap();

        assert_eq!(found.denied.len(), 1);
        assert!(found.read_only_folders(Path::new("/r")).is_empty());
    }

    #[test]
    fn a_path_that_could_not_be_checked_inside_a_folder_makes_that_folder_read_only_too() {
        let tree = tree();

        tree.unreadable.borrow_mut().push("/r/sub/deep.txt".into());

        let found = names(&tree, Path::new("/r"), BIG, 0).unwrap();

        assert!(found
            .read_only_folders(Path::new("/r"))
            .contains(&PathBuf::from("/r/sub")));
    }

    #[test]
    fn a_path_outside_the_root_names_no_folder_of_it() {
        let found = Found {
            denied: vec![("/elsewhere/x/y.txt".into(), "a file with 2 names".into())],
            visited: 1,
        };

        assert!(found.read_only_folders(Path::new("/r")).is_empty());
    }

    #[test]
    fn a_link_at_the_root_is_denied_whole() {
        let tree = Memory::default();

        tree.link("/r", "D:(A;;FA;;;SY)");

        assert_eq!(
            denied(&names(&tree, Path::new("/r"), BIG, 0).unwrap()),
            ["/r"]
        );
    }

    #[test]
    fn what_cannot_be_looked_at_is_denied_not_allowed() {
        let tree = tree();

        tree.unreadable.borrow_mut().push("/r/sub".into());

        let found = names(&tree, Path::new("/r"), BIG, 0).unwrap();

        assert!(denied(&found).contains(&"/r/sub".to_owned()));
        assert!(found
            .denied
            .iter()
            .any(|(_, why)| why.contains("could not be checked")));
    }

    #[test]
    fn a_walk_over_its_entry_bound_refuses_and_names_the_bound() {
        let error = names(
            &tree(),
            Path::new("/r"),
            Bounds {
                entries: 6,
                denied: 100,
            },
            0,
        )
        .unwrap_err();

        assert!(error.contains("more than 6 files and folders"), "{error}");
        // Folders walked before this one count against the same bound.
        assert!(names(
            &tree(),
            Path::new("/r"),
            Bounds {
                entries: 10,
                denied: 100
            },
            4
        )
        .is_err());
        assert!(names(
            &tree(),
            Path::new("/r"),
            Bounds {
                entries: 10,
                denied: 100
            },
            3
        )
        .is_ok());
    }

    #[test]
    fn a_deny_list_over_its_bound_refuses() {
        let error = names(
            &tree(),
            Path::new("/r"),
            Bounds {
                entries: 1000,
                denied: 2,
            },
            0,
        )
        .unwrap_err();

        assert!(error.contains("more than 2 files"), "{error}");
        assert!(names(
            &tree(),
            Path::new("/r"),
            Bounds {
                entries: 1000,
                denied: 3
            },
            0
        )
        .is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn a_real_folder_is_walked_for_hard_links_and_symbolic_links() {
        let dir = crate::test_dir::TestDir::new("winconfine-walk").canonical();
        let outside = crate::test_dir::TestDir::new("winconfine-walk-outside").canonical();
        let root = dir.path().join("work");

        std::fs::create_dir_all(root.join("sub")).unwrap();
        std::fs::write(root.join("plain.txt"), "a").unwrap();
        std::fs::write(root.join("sub/deep.txt"), "b").unwrap();
        std::fs::write(outside.path().join("secret.txt"), "s").unwrap();
        std::fs::hard_link(
            outside.path().join("secret.txt"),
            root.join("sub/linked.txt"),
        )
        .unwrap();
        std::os::unix::fs::symlink(outside.path(), root.join("out")).unwrap();

        let found = names(&Disk, &root, BIG, 0).unwrap();

        assert_eq!(
            denied(&found),
            [
                root.join("out").to_string_lossy().into_owned(),
                root.join("sub/linked.txt").to_string_lossy().into_owned()
            ]
        );
    }
}
