//! The ACE journal of Tier B, as a probe: every change is written to disk, and synced, before it is made, and recovery undoes
//! whatever the journal names whether or not the change happened. It records what a crash can leave, so the spike can show that
//! a recovery step restores the folders; it is not the shipped mechanism.
//!
//! A grant is a tree (`TreeRecord`): the original DACL of every object, written first, then one object at a time (`acl.rs`).

use std::collections::HashSet;
use std::io::Write;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::acl::{self, Object};
use crate::sys::{Result, Sid};

#[derive(Serialize, Deserialize, Clone)]
pub struct TreeRecord {
    pub root: PathBuf,
    pub sid: String,
    pub mask: u32,
    pub objects: Vec<Object>,
    pub skipped: Vec<(PathBuf, String)>,
}

#[derive(Serialize, Deserialize, Default)]
struct Content {
    trees: Vec<TreeRecord>,
    /// An AppContainer profile created for the run; recovery deletes it.
    profile: Option<String>,
}

pub struct Journal {
    path: PathBuf,
    content: Content,
}

/// What a walked grant did.
pub struct Granted {
    pub changed: usize,
    pub failed: Vec<String>,
    pub skipped: Vec<(PathBuf, String)>,
}

impl Journal {
    pub fn open(path: &Path) -> Journal {
        let content = std::fs::read(path)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();

        Journal {
            path: path.to_path_buf(),
            content,
        }
    }

    /// Writes the whole journal beside itself, syncs it, and renames it into place: a crash leaves the old one or the new one.
    fn save(&self) -> Result<()> {
        let temporary = self.path.with_extension("tmp");
        let mut file =
            std::fs::File::create(&temporary).map_err(|e| format!("create the journal: {e}"))?;

        file.write_all(&serde_json::to_vec(&self.content).map_err(|e| e.to_string())?)
            .and_then(|()| file.sync_all())
            .map_err(|e| format!("write the journal: {e}"))?;

        std::fs::rename(&temporary, &self.path).map_err(|e| format!("replace the journal: {e}"))
    }

    pub fn note_profile(&mut self, name: &str) -> Result<()> {
        self.content.profile = Some(name.to_owned());

        self.save()
    }

    /// Plans the walk, writes the plan (every original DACL) in one synced write, then changes the objects one by one.
    /// `after_each` is called with the count of objects changed so far (a test kills the process from it).
    pub fn grant_tree(
        &mut self,
        root: &Path,
        sid: &Sid,
        mask: u32,
        mut after_each: impl FnMut(usize),
    ) -> Result<Granted> {
        let plan = acl::plan(root);
        let objects = plan.objects.clone();

        self.content.trees.push(TreeRecord {
            root: root.to_path_buf(),
            sid: sid.text(),
            mask,
            objects: plan.objects,
            skipped: plan.skipped.clone(),
        });
        self.save()?;

        let mut changed = 0;
        let mut failed = Vec::new();

        after_each(0);

        for object in &objects {
            match acl::apply(object, sid, mask) {
                Ok(()) => changed += 1,
                Err(error) => failed.push(format!("{}: {error}", object.path.display())),
            }

            after_each(changed);
        }

        Ok(Granted {
            changed,
            failed,
            skipped: plan.skipped,
        })
    }

    /// Undoes everything the journal names, then the profile, then removes the journal. Safe to run again, after a crash in
    /// the middle of it too. The lines say what was done. `after_each` is called after each object restored.
    pub fn recover_with(path: &Path, mut after_each: impl FnMut(usize)) -> Vec<String> {
        let journal = Journal::open(path);
        let mut lines = Vec::new();

        let mut done = 0;

        for tree in journal.content.trees.iter().rev() {
            let (mut restored, mut gone, mut failed, mut stripped) = (0, 0, Vec::new(), 0);
            let known: HashSet<&Path> = tree.objects.iter().map(|o| o.path.as_path()).collect();

            for object in tree.objects.iter().rev() {
                if !object.path.exists() {
                    gone += 1;

                    continue;
                }

                match acl::restore(&object.path, &object.original) {
                    Ok(true) => restored += 1,
                    Ok(false) => {}
                    Err(error) => failed.push(format!("{}: {error}", object.path.display())),
                }

                done += 1;
                after_each(done);
            }

            // What was made under the root while the grant was in place carries the entry through inheritance and has no
            // original: take the entry out and leave the rest.
            let mut now = Vec::new();

            acl::walk(&tree.root, &mut now);

            for path in now.iter().filter(|p| !known.contains(p.as_path())) {
                match acl::strip(path, &tree.sid) {
                    Ok(true) => stripped += 1,
                    Ok(false) => {}
                    Err(error) => failed.push(format!("{}: {error}", path.display())),
                }
            }

            lines.push(format!(
                "tree {}: {restored} restored, {stripped} created since stripped, {gone} gone, {} failed, {} left out at the grant{}",
                tree.root.display(),
                failed.len(),
                tree.skipped.len(),
                failed
                    .first()
                    .map_or(String::new(), |first| format!("; first failure: {first}"))
            ));
        }

        if let Some(name) = &journal.content.profile {
            lines.push(format!(
                "profile {name}: {}",
                crate::container::delete(name)
            ));
        }

        let _ = std::fs::remove_file(path);

        lines
    }

    pub fn recover(path: &Path) -> Vec<String> {
        Journal::recover_with(path, |_| {})
    }
}
