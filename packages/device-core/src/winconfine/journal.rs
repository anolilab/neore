//! The journal of Tier B: what the grant changed on the person's folders, so a crash leaves nothing granted.
//!
//! **The rule.** Before the first change to any object, the whole plan is written in one synced file: every object's path, its file
//! identity and its **original** descriptor text, exactly as the system gave it. Then the objects are changed one by one, each on
//! its own open handle and only if it is still what the plan saw ([`judge::still_as_planned`]); the text each object holds after
//! the change is written down at the end of the grant. Recovery judges what each object holds **now** ([`judge::undo`]):
//!
//! - its original text: nothing to do (a grant that never reached it, a second recovery, an object the account may not change);
//! - the text the session left: the original is written back, exactly;
//! - something else (the person edited the permissions meanwhile): only the session's own entry is taken out, and the rest stays
//!   as it is now, never overwritten;
//! - another object under the name (two files' names swapped, a link, a file with several names now): left alone.
//!
//! It also takes the session's entry out of what was made under a granted folder since (such an object inherited it and has no
//! original). It is safe to run again, in the middle of a run too, and the journal is removed only when nothing failed.
//!
//! **Why not the system's propagation.** A grant by the system's own walk (`SetNamedSecurityInfo` with inheritance) followed a
//! hard link and changed an outside file's permissions, and its undo did not restore exactly (explicit entries came back as
//! inherited ones): measured. So the grant is made object by object from the plan, skipping every reparse point and every file
//! with more than one name, and recorded exactly.
//!
//! **What it bounds.** A tree with more changeable objects than the bound is refused before the first change, and nothing is
//! written ([`MAX_OBJECTS`]): the journal is one file written at once, and a grant of a tree that large is slow on every start.
//!
//! The logic is generic over a [`Store`], so its tests run on every platform against a fake descriptor store and a real journal
//! file; the real store is `win.rs`.

mod judge;
mod plan;
#[cfg(test)]
mod tests;

use std::collections::HashSet;
use std::io::Write;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::dacl;
use super::tree::{Facts, Identity, Reason, Tree};
use judge::{still_as_planned, undo, Undo};

/// Changeable objects of one grant. 50,000 objects make a journal of about 10 MB written twice per session and a grant of
/// about 8 s on arm64 (measured 1.7 s for 6,000). Chosen, not measured at this size.
pub const MAX_OBJECTS: usize = 50_000;

/// One object as the store reads it through one open handle: what it is, and its descriptor text, read raw (as the object stores
/// it: the helpers that mark inherited entries by comparing with the parent's present descriptor read one object differently once
/// its parent has changed, and a restore compared that way is not a restore).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Seen {
    pub facts: Facts,
    pub dacl: String,
}

/// What an edit does with what it saw.
#[derive(Debug, PartialEq, Eq)]
pub enum Edit {
    /// Nothing: the object is not opened for writing at all, so an object the account may not change is no failure.
    Leave,
    /// Set this descriptor text.
    Set(String),
    /// Set this descriptor text and make the object read back as exactly it: the system drops the auto-inherited flag of a list
    /// unless the request for it comes with the descriptor, so the store asks again that way when the first write did not read back
    /// as written. For the put-back of an original.
    Restore(String),
}

/// What the journal needs of the descriptor store.
pub trait Store: Tree {
    /// The object, a link not followed.
    fn seen(&self, path: &Path) -> Result<Seen, String>;

    /// Looks at the object and asks `decide` what to do with what it saw; on [`Edit::Set`] or [`Edit::Restore`] the descriptor is set
    /// **on a handle that still shows what `decide` saw** (an object that changed in between is an error, not a write), and the
    /// text the object holds afterwards is returned. [`Edit::Leave`] returns `None`, and opens the object for reading only.
    fn edit(
        &self,
        path: &Path,
        decide: &mut dyn FnMut(&Seen) -> Result<Edit, String>,
    ) -> Result<Option<String>, String>;

    fn exists(&self, path: &Path) -> bool;

    /// The object's descriptor text.
    fn dacl(&self, path: &Path) -> Result<String, String> {
        Ok(self.seen(path)?.dacl)
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct Object {
    pub path: PathBuf,
    pub dir: bool,
    /// The descriptor text exactly as the system gave it.
    pub original: String,
    /// Which object the path named when it was planned.
    pub identity: Identity,
    /// The text the object held after the grant changed it; absent until the grant finished (a crash before that is recovered from
    /// the original alone).
    #[serde(default)]
    pub granted: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct TreeRecord {
    pub root: PathBuf,
    pub sid: String,
    pub objects: Vec<Object>,
    /// What was left out and why. Only counted and shown, so a name that is not valid Unicode is written lossily here (it could not
    /// be saved otherwise, and one such file would make the whole project impossible to grant).
    pub skipped: Vec<(String, String)>,
    /// A grant of single objects (the ancestors of an approved folder), not of a tree: its entry does not inherit, so nothing was made
    /// below these objects with it, and recovery must not walk below them (the first of them is a drive root).
    #[serde(default)]
    pub single: bool,
}

/// The file's content. `version` lets a later build refuse a format it does not know instead of guessing.
#[derive(Serialize, Deserialize, Default, Debug, PartialEq, Eq)]
pub struct Record {
    pub version: u32,
    pub trees: Vec<TreeRecord>,
    /// The profile created for the session; recovery deletes it.
    pub profile: Option<String>,
    /// A folder made for the session's private temp folders; recovery removes it.
    pub scratch: Option<PathBuf>,
}

const VERSION: u32 = 2;

#[derive(Debug)]
pub struct Journal {
    path: PathBuf,
    record: Record,
}

/// What a grant did.
#[derive(Debug, Default)]
pub struct Granted {
    pub changed: usize,
    pub failed: Vec<String>,
    pub skipped: Vec<Reason>,
}

/// What a recovery did, in lines a person can read, and whether it is complete: when nothing failed the journal is gone and
/// nothing is granted any more. (Objects the person changed meanwhile and objects that are not the ones recorded are not failures:
/// they were left as they are, and counted.)
#[derive(Debug, Default)]
pub struct Recovered {
    pub lines: Vec<String>,
    pub failures: usize,
    pub kept_theirs: usize,
    pub replaced: usize,
}

impl Recovered {
    /// Nothing is left granted and the journal is removed.
    pub fn complete(&self) -> bool {
        self.failures == 0
    }
}

impl Journal {
    /// The journal at `path`: what a crashed session left, or an empty one. A file that cannot be read is an error, never an
    /// empty journal (an unreadable journal means changes nobody can undo, and a session must not start on top of them).
    pub fn open(path: &Path) -> Result<Journal, String> {
        let record = match std::fs::read(path) {
            Ok(bytes) => {
                let record: Record = serde_json::from_slice(&bytes)
                    .map_err(|_| "the journal of an earlier session is unreadable".to_owned())?;

                if record.version != VERSION {
                    return Err(
                        "the journal of an earlier session has a format this build does not know"
                            .into(),
                    );
                }

                record
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Record {
                version: VERSION,
                ..Record::default()
            },
            Err(error) => return Err(format!("the journal cannot be read: {error}")),
        };

        Ok(Journal {
            path: path.to_path_buf(),
            record,
        })
    }

    pub fn is_empty(&self) -> bool {
        self.record.trees.is_empty()
            && self.record.profile.is_none()
            && self.record.scratch.is_none()
    }

    /// Writes the whole journal beside itself, syncs it, and renames it into place: a crash leaves the old one or the new one.
    /// (The file is synced; the directory entry is not, which Windows has no call for.)
    fn save(&self) -> Result<(), String> {
        let temporary = self.path.with_extension("tmp");
        let bytes = serde_json::to_vec(&self.record).map_err(|error| error.to_string())?;
        let write = || -> std::io::Result<()> {
            let mut file = std::fs::File::create(&temporary)?;

            file.write_all(&bytes)?;
            file.sync_all()?;

            std::fs::rename(&temporary, &self.path)
        };

        write().map_err(|error| format!("the journal cannot be written: {error}"))
    }

    /// Notes the profile created for this session, so recovery deletes it.
    pub fn note_profile(&mut self, name: &str) -> Result<(), String> {
        self.record.profile = Some(name.to_owned());

        self.save()
    }

    /// Notes the folder made for the session's private temp folders, so recovery removes it.
    pub fn note_scratch(&mut self, path: &Path) -> Result<(), String> {
        self.record.scratch = Some(path.to_path_buf());

        self.save()
    }

    /// Plans the grant of `root` and everything under it, writes the plan (every original descriptor) in one synced write, then
    /// changes the objects one by one. A tree over `limit` objects is refused before anything is written or changed. `after_each`
    /// gets the number of objects changed so far (a test stops the process from it).
    pub fn grant(
        &mut self,
        store: &dyn Store,
        root: &Path,
        sid: &str,
        mask: u32,
        limit: usize,
        after_each: impl FnMut(usize),
    ) -> Result<Granted, String> {
        let plan = plan::tree(store, root, limit)?;

        self.commit(store, root, sid, mask, false, plan, after_each)
    }

    /// Grants `mask` on each of `paths` alone, **not inherited** (a folder on the way to an approved folder: `serving` is that
    /// folder): the same journal, the same exact restore, no walk below them. A path that is a link, is not a folder or cannot be
    /// read is left out and listed. Nothing is written when none can be changed.
    pub fn grant_each(
        &mut self,
        store: &dyn Store,
        serving: &Path,
        paths: &[PathBuf],
        sid: &str,
        mask: u32,
        after_each: impl FnMut(usize),
    ) -> Result<Granted, String> {
        let plan = plan::each(store, paths);

        if plan.objects.is_empty() {
            return Ok(Granted {
                skipped: plan.skipped,
                ..Granted::default()
            });
        }

        self.commit(store, serving, sid, mask, true, plan, after_each)
    }

    /// Writes the plan (every original descriptor, in one synced write), changes the objects one by one, and writes down what each
    /// holds afterwards.
    #[allow(clippy::too_many_arguments)]
    fn commit(
        &mut self,
        store: &dyn Store,
        root: &Path,
        sid: &str,
        mask: u32,
        single: bool,
        plan: plan::Plan,
        mut after_each: impl FnMut(usize),
    ) -> Result<Granted, String> {
        let objects = plan.objects.clone();

        self.record.trees.push(TreeRecord {
            root: root.to_path_buf(),
            sid: sid.to_owned(),
            objects: plan.objects,
            skipped: plan
                .skipped
                .iter()
                .map(|(path, why)| (path.to_string_lossy().into_owned(), why.clone()))
                .collect(),
            single,
        });

        if let Err(error) = self.save() {
            self.record.trees.pop();

            return Err(error);
        }

        let at = self.record.trees.len() - 1;
        let mut granted = Granted {
            skipped: plan.skipped,
            ..Granted::default()
        };
        let mut texts = Vec::new();

        after_each(0);

        for (index, object) in objects.iter().enumerate() {
            let outcome = store.edit(&object.path, &mut |seen| {
                still_as_planned(seen, object)?;

                dacl::with_ace(&object.original, sid, mask, object.dir && !single)
                    .map(Edit::Set)
                    .ok_or_else(|| "it has no list of entries to add to".to_owned())
            });

            match outcome {
                Ok(Some(text)) => {
                    granted.changed += 1;
                    texts.push((index, text));
                }
                Ok(None) => {}
                Err(error) => granted
                    .failed
                    .push(format!("{}: {error}", object.path.display())),
            }

            after_each(granted.changed);
        }

        // What each object holds now, so the end of the session can tell "as the session left it" from "changed since". Not
        // written, the end falls back on the original alone (the case of a crash right here).
        for (index, text) in texts {
            self.record.trees[at].objects[index].granted = Some(text);
        }

        let _ = self.save();

        Ok(granted)
    }

    /// Undoes everything the journal at `path` names, then the profile and the scratch folder, and removes the journal when
    /// nothing failed. `delete_profile` is the system's call.
    pub fn recover(
        path: &Path,
        store: &dyn Store,
        delete_profile: &dyn Fn(&str) -> Result<(), String>,
    ) -> Result<Recovered, String> {
        let journal = Journal::open(path)?;
        let mut report = Recovered::default();

        for tree in journal.record.trees.iter().rev() {
            let mut counts = Counts::default();
            let known: HashSet<&Path> = tree
                .objects
                .iter()
                .map(|object| object.path.as_path())
                .collect();

            for object in tree.objects.iter().rev() {
                undo_one(store, &tree.sid, object, &mut counts);
            }

            // What was made under the root while the grant was in place inherited the entry and has no original: the entry
            // is taken out and the rest left as it is. A link is changed itself and never entered.
            let mut pending = if tree.single {
                Vec::new()
            } else {
                vec![tree.root.clone()]
            };

            while let Some(current) = pending.pop() {
                if !known.contains(current.as_path()) {
                    strip_one(store, &tree.sid, &current, &mut counts);
                }

                if let Ok(facts) = store.facts(&current) {
                    if facts.dir && !facts.reparse {
                        if let Ok(children) = store.children(&current) {
                            pending.extend(children);
                        }
                    }
                }
            }

            report.lines.push(format!(
                "{}: {} restored, {} made since cleaned, {} gone, {} failed, {} left out when granted{}{}{}",
                tree.root.display(),
                counts.restored,
                counts.stripped,
                counts.gone,
                counts.failed.len(),
                tree.skipped.len(),
                if counts.kept_theirs == 0 {
                    String::new()
                } else {
                    format!(
                        "; {} changed by someone else since (only the session's entry was taken out)",
                        counts.kept_theirs
                    )
                },
                counts
                    .replaced
                    .first()
                    .map_or(String::new(), |first| format!(
                        "; {} not the objects recorded, left alone (first: {first})",
                        counts.replaced.len()
                    )),
                counts
                    .failed
                    .first()
                    .map_or(String::new(), |first| format!("; first failure: {first}"))
            ));
            report.failures += counts.failed.len();
            report.kept_theirs += counts.kept_theirs;
            report.replaced += counts.replaced.len();
        }

        if let Some(name) = &journal.record.profile {
            match delete_profile(name) {
                Ok(()) => report
                    .lines
                    .push("the session's profile was removed".into()),
                Err(error) => {
                    report.failures += 1;
                    report.lines.push(format!(
                        "the session's profile could not be removed: {error}"
                    ));
                }
            }
        }

        if let Some(scratch) = &journal.record.scratch {
            if let Err(error) = std::fs::remove_dir_all(scratch) {
                if error.kind() != std::io::ErrorKind::NotFound {
                    report.failures += 1;
                    report.lines.push(format!(
                        "the session's temp folder could not be removed: {error}"
                    ));
                }
            }
        }

        if report.complete() {
            let _ = std::fs::remove_file(path);
        }

        Ok(report)
    }
}

#[derive(Default)]
struct Counts {
    restored: usize,
    stripped: usize,
    gone: usize,
    kept_theirs: usize,
    replaced: Vec<String>,
    failed: Vec<String>,
}

/// Puts one recorded object back, as [`judge::undo`] says.
fn undo_one(store: &dyn Store, sid: &str, object: &Object, counts: &mut Counts) {
    if !store.exists(&object.path) {
        counts.gone += 1;

        return;
    }

    let mut verdict = Undo::Nothing;
    let written = store.edit(&object.path, &mut |seen| {
        verdict = undo(seen, object, sid);

        Ok(match &verdict {
            Undo::Restore(text) => Edit::Restore(text.clone()),
            Undo::KeepTheirs(text) => Edit::Set(text.clone()),
            Undo::Nothing | Undo::Replaced(_) => Edit::Leave,
        })
    });

    match (written, verdict) {
        (Err(error), _) => counts
            .failed
            .push(format!("{}: {error}", object.path.display())),
        (Ok(read_back), Undo::Restore(original)) => {
            if read_back.as_deref() == Some(original.as_str()) {
                counts.restored += 1;
            } else {
                counts.failed.push(format!(
                    "{}: it was written back differently from what was recorded",
                    object.path.display()
                ));
            }
        }
        (Ok(_), Undo::KeepTheirs(_)) => counts.kept_theirs += 1,
        (Ok(_), Undo::Replaced(why)) => counts
            .replaced
            .push(format!("{}: {why}", object.path.display())),
        (Ok(_), Undo::Nothing) => {}
    }
}

/// Takes the session's entries out of an object the grant did not record (one made under a granted folder since).
fn strip_one(store: &dyn Store, sid: &str, path: &Path, counts: &mut Counts) {
    let mut link = false;
    let result = store.edit(path, &mut |seen| {
        link = seen.facts.reparse;

        Ok(match dacl::without_ace(&seen.dacl, sid) {
            Some(text) => Edit::Set(text),
            None => Edit::Leave,
        })
    });

    match result {
        Ok(Some(_)) => counts.stripped += 1,
        Ok(None) => {}
        // A link is changed itself (its own handle, never the target's). Whether the system takes the change was not confirmed,
        // so a refusal there is not a failure of the recovery: the link names an identity that no longer exists.
        Err(_) if link => {}
        Err(error) => counts.failed.push(format!("{}: {error}", path.display())),
    }
}
