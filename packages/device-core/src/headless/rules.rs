//! What a headless machine may do with nobody at it. The owner decides beforehand, on the machine, with
//! `neore-host allow`; everything is refused until then. The rules live beside the pairing (`rules.json`, in the 0700
//! folder) and belong to it: they name the device they were made for, and another pairing starts with none.
//!
//! They only narrow. A call the rules let through is still planned against the shared folders and run in the sandbox
//! (`actions.rs`, `sandbox.rs`) like any other; there is no rule to run a command without one.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::serve::Accepted;
use super::vault::{read_trusted, replace_file, Vault};
use crate::protect::is_below;
use crate::sandbox::{self, NetworkTier, Support};
use crate::{actions, engine};

pub const RULES_FILE: &str = "rules.json";

/// The tools a machine can offer: the built-in ones `actions::plan_builtin` plans.
pub const TOOLS: &[&str] = &["fs_list", "fs_read", "fs_write", "shell_run"];

/// A shared folder as it was when it was allowed: its real path, and which folder that was. A command that takes the folder
/// away can leave a link or another folder under its name, which nobody allowed.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Folder {
    pub path: String,
    /// The device and inode; absent on Windows, where no command runs and the path alone is compared.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    id: Option<(u64, u64)>,
}

impl Folder {
    /// `path` is a real one (`validate_roots`).
    fn at(path: &str) -> Option<Folder> {
        let metadata = std::fs::symlink_metadata(path).ok()?;

        #[cfg(unix)]
        let id = {
            use std::os::unix::fs::MetadataExt;

            Some((metadata.dev(), metadata.ino()))
        };
        #[cfg(not(unix))]
        let id = None;

        metadata.is_dir().then(|| Folder {
            path: path.to_owned(),
            id,
        })
    }

    /// The path, while it is still that folder and no part of it a link.
    fn unchanged(&self) -> Option<PathBuf> {
        let real = std::fs::canonicalize(&self.path).ok()?;

        (real == Path::new(&self.path) && Folder::at(&self.path).as_ref() == Some(self))
            .then_some(real)
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Rules {
    pub device_id: String,
    /// None lies in another: the outer one covers it.
    #[serde(default)]
    pub folders: Vec<Folder>,
    /// Shell commands may use the network.
    #[serde(default)]
    pub network: bool,
    #[serde(default)]
    pub tools: Vec<String>,
}

/// What one `allow` or `disallow` names.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Change {
    pub folders: Vec<String>,
    pub network: bool,
    pub tools: Vec<String>,
}

/// What must not be reachable through a shared folder: this program, what starts it and what tells it whom to obey. A
/// call that could write one of them could change its own rules.
fn kept_out(dir: &Path) -> Vec<PathBuf> {
    let units = sandbox::home()
        .map(|home| super::service::unit_folders(&home))
        .unwrap_or_default();

    std::iter::once(dir.to_owned())
        .chain(std::env::current_exe().ok())
        .chain(units)
        .map(|place| std::fs::canonicalize(&place).unwrap_or(place))
        .collect()
}

fn exposes(folder: &Path, kept_out: &[PathBuf]) -> bool {
    kept_out
        .iter()
        .any(|place| is_below(place, folder) || is_below(folder, place))
}

impl Rules {
    /// The rules of `device_id` in `dir`: none when there is no file, or when it was made for another pairing. A file
    /// that cannot be read is an error, and the caller then allows nothing.
    pub fn load(dir: &Path, device_id: &str) -> Result<Rules, String> {
        let none = || Rules {
            device_id: device_id.to_owned(),
            ..Rules::default()
        };
        let path = dir.join(RULES_FILE);
        let Some((text, _)) = read_trusted(&path)? else {
            return Ok(none());
        };
        let rules: Rules = serde_json::from_str(&text).map_err(|_| {
            format!(
                "{} is damaged; remove it and allow again what this machine may do",
                path.display()
            )
        })?;

        Ok(if rules.device_id == device_id {
            rules
        } else {
            none()
        })
    }

    fn save(&self, dir: &Path) -> Result<(), String> {
        let text = serde_json::to_vec_pretty(self).map_err(|error| error.to_string())?;

        replace_file(&dir.join(RULES_FILE), &text)
    }

    /// The shared folders as they are now: the very folders that were allowed, and holding nothing of [`kept_out`]. Judged
    /// for every call, because a folder can be replaced after it was allowed. The paths are used as they are from here on:
    /// resolving one again would follow what took its place meanwhile.
    pub fn roots(&self, dir: &Path) -> Vec<PathBuf> {
        let kept_out = kept_out(dir);
        // Without a home folder nobody can tell whether a root exposes it.
        let Some(home) = actions::canonical_home() else {
            return Vec::new();
        };

        self.folders
            .iter()
            .filter_map(Folder::unchanged)
            .filter(|root| actions::refused_root(root, Some(&home)).is_none())
            .filter(|root| !exposes(root, &kept_out))
            .collect()
    }

    /// Why shell commands cannot run here although they are allowed, or `None`.
    pub fn shell_problem(&self, dir: &Path, support: &Support) -> Option<String> {
        let home = actions::canonical_home();
        let policy = match sandbox::policy_for_call(
            support,
            false,
            NetworkTier::from_allowed(self.network),
            &self.roots(dir),
            home.as_deref(),
        ) {
            Ok(policy) => policy?,
            Err(reason) => return Some(reason),
        };

        if let Err(reason) = sandbox::local_ipc_support() {
            return Some(format!(
                "a command could reach the services around it: {reason}"
            ));
        }

        // The sandbox hides the home folder, but for the toolchains in it, and not every other place; the pairing folder may
        // hold the device secret. Both by their real paths: a link in the home folder can lead out of it.
        let hidden = home
            .zip(std::fs::canonicalize(dir).ok())
            .is_some_and(|(home, dir)| {
                is_below(&dir, &home)
                    && !policy.readable.iter().any(|readable| {
                        std::fs::canonicalize(readable).is_ok_and(|real| is_below(&dir, &real))
                    })
            });

        (!hidden).then(|| {
            "the pairing folder is not hidden in the home folder, so a command could read it".into()
        })
    }

    /// The tools of the signed manifest: those allowed, able to run, and with a folder to run in.
    pub fn offered(&self, dir: &Path, name: &str, support: &Support) -> Vec<Value> {
        let shell = self.allows("shell_run") && self.shell_problem(dir, support).is_none();

        engine::builtin_tools(&self.roots(dir), &format!("the user's machine \"{name}\""))
            .into_iter()
            .filter(|tool| match tool["name"].as_str() {
                Some("shell_run") => shell,
                Some(name) => self.allows(name),
                None => false,
            })
            .collect()
    }

    fn allows(&self, tool: &str) -> bool {
        self.tools.iter().any(|allowed| allowed == tool)
    }

    /// Whether a verified call may run. The refusal goes back to the chat, so it says what the owner can do about it
    /// and names no folder.
    pub fn judge(&self, call: &Accepted, dir: &Path, support: &Support) -> Result<(), String> {
        let tool = call.tool.as_str();

        if !TOOLS.contains(&tool) {
            return Err(format!("{tool} is not a tool of this machine"));
        }

        if !self.allows(tool) {
            return Err(format!(
                "this machine's rules do not allow {tool}. Its owner can allow it there with `neore-host allow --tool {tool}`"
            ));
        }

        // A desktop asks its person about every such call, whatever its rules say. Here there is nobody to ask.
        if call.tainted {
            return Err("this chat has read content from outside, and nobody is at this machine to check the action. Ask for it in a new chat, before anything else is read".into());
        }

        if self.roots(dir).is_empty() {
            return Err("no folder is shared on this machine. Its owner can share one there with `neore-host allow --folder <path>`".into());
        }

        match tool {
            "shell_run" => self.shell_problem(dir, support).map_or(Ok(()), Err),
            _ => Ok(()),
        }
    }

    /// The rules as `neore-host rules` prints them.
    pub fn describe(&self, dir: &Path, support: &Support) -> String {
        let mut lines = Vec::new();
        let roots = self.roots(dir);

        if self.folders.is_empty() {
            lines.push("Shared folders: none".to_owned());
        } else {
            lines.push("Shared folders:".to_owned());

            for Folder { path, .. } in &self.folders {
                let usable = roots.iter().any(|root| root == Path::new(path));

                lines.push(format!(
                    "  {path}{}",
                    if usable {
                        ""
                    } else {
                        "  (not used: gone, no longer the folder that was allowed, or holding this program's own files; allow it again if that is right)"
                    }
                ));
            }
        }

        lines.push(format!(
            "Tools: {}",
            if self.tools.is_empty() {
                "none".to_owned()
            } else {
                self.tools.join(", ")
            }
        ));
        lines.push(format!(
            "Network for shell commands: {}",
            if self.network { "allowed" } else { "blocked" }
        ));

        if self.allows("shell_run") {
            if let Some(problem) = self.shell_problem(dir, support) {
                lines.push(format!("shell_run is allowed but cannot run: {problem}"));
            }
        }

        if roots.is_empty() || self.tools.is_empty() {
            lines.push(
                "Nothing can run until at least one folder and one tool are allowed (see `neore-host allow --help`)."
                    .to_owned(),
            );
        }

        lines.join("\n")
    }

    pub fn as_json(&self) -> Value {
        let folders: Vec<&str> = self
            .folders
            .iter()
            .map(|folder| folder.path.as_str())
            .collect();

        json!({ "folders": folders, "network": self.network, "tools": self.tools })
    }

    fn allow(&mut self, change: Change, dir: &Path) -> Result<(), String> {
        let kept_out = kept_out(dir);

        // Only what is named now is resolved: a folder allowed earlier that became a link would be allowed anew at its target.
        for path in engine::validate_roots(&change.folders)? {
            if exposes(Path::new(&path), &kept_out) {
                return Err(format!(
                    "{path}: it holds this program, its service or its pairing, which a call must not be able to change"
                ));
            }

            let folder = Folder::at(&path).ok_or_else(|| format!("{path}: not a folder"))?;

            // Allowed again, it counts as it is now; what lies in it is covered by it.
            self.folders
                .retain(|kept| !Path::new(&kept.path).starts_with(&path));

            if !self
                .folders
                .iter()
                .any(|kept| Path::new(&path).starts_with(&kept.path))
            {
                self.folders.push(folder);
            }
        }

        if self.folders.len() > actions::MAX_ROOTS {
            return Err(format!("at most {} folders", actions::MAX_ROOTS));
        }

        for tool in change.tools {
            if !TOOLS.contains(&tool.as_str()) {
                return Err(format!(
                    "{tool} is not a tool of this machine (it has {})",
                    TOOLS.join(", ")
                ));
            }

            if !self.tools.contains(&tool) {
                self.tools.push(tool);
            }
        }

        self.tools.sort();
        self.network |= change.network;

        Ok(())
    }

    fn disallow(&mut self, change: Change) -> Result<(), String> {
        for folder in change.folders {
            // A folder that is gone can only be named as it was stored.
            let real = std::fs::canonicalize(&folder)
                .map(|path| path.to_string_lossy().into_owned())
                .unwrap_or_else(|_| folder.clone());
            let before = self.folders.len();

            self.folders
                .retain(|kept| kept.path != real && kept.path != folder);

            if self.folders.len() == before {
                return Err(format!("{folder} is not a shared folder of this machine"));
            }
        }

        for tool in change.tools {
            if !TOOLS.contains(&tool.as_str()) {
                return Err(format!("{tool} is not a tool of this machine"));
            }

            self.tools.retain(|kept| *kept != tool);
        }

        self.network &= !change.network;

        Ok(())
    }
}

/// Changes the paired machine's rules, under the vault's lock so an `unpair` or a second change cannot interleave. A
/// running service reads them for every call, so the change holds from the next one.
pub fn change(vault: &Vault<'_>, allow: bool, change: Change) -> Result<Rules, String> {
    vault.while_paired(|record| {
        let mut rules = Rules::load(vault.dir(), &record.device_id)?;

        if allow {
            rules.allow(change, vault.dir())?;
        } else {
            rules.disallow(change)?;
        }

        rules.save(vault.dir())?;

        Ok(rules)
    })
}

#[cfg(test)]
#[path = "rules_tests.rs"]
mod tests;
