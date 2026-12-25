//! Planning a grant: which objects can be changed, and each one's original descriptor. Nothing here changes anything.

use std::path::{Path, PathBuf};

use super::super::dacl;
use super::super::tree::Reason;
use super::{Object, Store};

#[derive(Debug, Default)]
pub(super) struct Plan {
    pub objects: Vec<Object>,
    pub skipped: Vec<Reason>,
}

/// One object as a grant would change it, or why it is left out. **The one place** that decides it: a link or a file with several
/// names (what a path rule cannot see through), a name the journal cannot hold (it is text), a descriptor that is unreadable or has
/// no list of entries to add to. With `require_dir` an object that is not a folder is left out too.
pub(super) fn plan_object(
    store: &dyn Store,
    path: &Path,
    require_dir: bool,
) -> Result<Object, String> {
    let seen = store.seen(path)?;

    if let Some(why) = seen.facts.hidden_from_path_rules() {
        return Err(why);
    }

    if require_dir && !seen.facts.dir {
        return Err("not a folder".into());
    }

    if path.to_str().is_none() {
        return Err("its name is not valid Unicode".into());
    }

    if dacl::split(&seen.dacl).is_none() {
        return Err("it has no list of entries to add to".into());
    }

    Ok(Object {
        path: path.to_path_buf(),
        dir: seen.facts.dir,
        original: seen.dacl,
        identity: seen.facts.identity,
        granted: None,
    })
}

/// Walks `root` and plans every object under it. A tree with `limit` or more changeable objects is refused.
pub(super) fn tree(store: &dyn Store, root: &Path, limit: usize) -> Result<Plan, String> {
    let mut plan = Plan::default();
    let mut pending = vec![root.to_path_buf()];

    while let Some(path) = pending.pop() {
        if plan.objects.len() >= limit {
            return Err(format!(
                "{} has more than {limit} files and folders: too many to give access to one by one",
                root.display()
            ));
        }

        match plan_object(store, &path, false) {
            Ok(object) => {
                let dir = object.dir;

                plan.objects.push(object);

                if dir {
                    match store.children(&path) {
                        Ok(children) => pending.extend(children),
                        Err(error) => plan
                            .skipped
                            .push((path, format!("its contents could not be listed: {error}"))),
                    }
                }
            }
            Err(why) => plan.skipped.push((path, why)),
        }
    }

    Ok(plan)
}

/// Plans each of `paths` alone, each of which must be a folder.
pub(super) fn each(store: &dyn Store, paths: &[PathBuf]) -> Plan {
    let mut plan = Plan::default();

    for path in paths {
        match plan_object(store, path, true) {
            Ok(object) => plan.objects.push(object),
            Err(why) => plan.skipped.push((path.clone(), why)),
        }
    }

    plan
}
