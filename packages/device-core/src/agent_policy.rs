//! The policy field of the first-party agent: what its tools may reach, as one value that every source of a start (the
//! core, which builds it from the person's settings, S1c, and a person's own launch, `agent/launch_policy.rs`) and the
//! agent (which reads it) share from this one definition.
//!
//! It is the only source of the agent's folders and shell settings. The model and the folder cannot influence it: it is
//! set by whoever starts the agent, either as an argument of the process (`neore-host agent --policy <json>`) or, for a
//! person's own launch, from their flags and their user-level config file. It holds no secret. **An invalid `--policy`
//! makes every tool refuse** (fail closed), and a launch that has no usable folder does not start:
//! [`AgentPolicy::parse`] refuses an unknown field, a missing `dataDir`, a wrong type, a name it does not know and an
//! empty list of folders, and [`resolve`] refuses a policy none of whose folders is shareable.
//!
//! [`resolve`]: AgentPolicy::resolve

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::actions::{self, Confinement, ShellSettings, MAX_ROOTS};
use crate::sandbox::NetworkTier;

/// The longest policy text the agent accepts.
pub const MAX_POLICY_BYTES: usize = 64 * 1024;

/// How the agent gets its keys and tokens.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Secrets {
    /// The first line of standard input, one JSON object of names and values, read before any ACP frame.
    Stdin,
}

/// The shell settings of the person ([`ShellSettings`] in a form that can be sent).
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ShellPolicy {
    /// The person turned "Require sandbox" off.
    #[serde(default)]
    pub allow_unsandboxed: bool,
    #[serde(default)]
    pub network: NetworkTier,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentPolicy {
    /// The folders the person approved for this agent: the only places its tools reach.
    pub roots: Vec<String>,
    #[serde(default)]
    pub shell: ShellPolicy,
    /// The login shell's `PATH` (the Dock does not give an app the person's), already cleaned by the starter.
    #[serde(default)]
    pub login_path: Option<String>,
    /// Where the keys come from; absent means the agent's own environment (a person's own launch).
    #[serde(default)]
    pub secrets: Option<Secrets>,
    /// The app's data folder, which holds the settings file (`device.json`) with the person's variables: a shared folder
    /// that contains it is refused, and the file is protected from the file tools. **Required**: a start that has no
    /// such folder (a server's host has no `device.json`) says `null`, so that leaving the field out is an error and
    /// cannot switch the check off by accident.
    #[serde(deserialize_with = "required")]
    pub data_dir: Option<String>,
}

/// A field that must be present, though its value may be `null`.
fn required<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<Option<String>, D::Error> {
    Option::deserialize(deserializer)
}

/// A policy turned into what the tools run with.
#[derive(Clone, Debug)]
pub struct Resolved {
    /// Canonical approved folders ([`actions::shareable_roots`]).
    pub roots: Vec<PathBuf>,
    pub shell: ShellSettings,
    pub confinement: Confinement,
}

impl AgentPolicy {
    /// The policy a starter wrote. Nothing is repaired: any doubt is a refusal, and the message names no value.
    pub fn parse(text: &str) -> Result<AgentPolicy, String> {
        if text.len() > MAX_POLICY_BYTES {
            return Err("the policy is too large".into());
        }

        let policy: AgentPolicy = serde_json::from_str(text)
            .map_err(|error| format!("the policy is not valid ({})", error_kind(&error)))?;

        policy.validate()
    }

    /// The checks every source of a policy goes through, whether it was parsed from text or built from a person's launch.
    pub fn validate(self) -> Result<AgentPolicy, String> {
        if self.roots.is_empty() || self.roots.len() > MAX_ROOTS {
            return Err("the policy names no approved folder, or too many".into());
        }

        if self
            .roots
            .iter()
            .chain(self.data_dir.iter())
            .any(|path| !Path::new(path).is_absolute() || path.contains('\0'))
        {
            return Err("the policy has a folder that is not an absolute path".into());
        }

        Ok(self)
    }

    /// The folders and options the tools run with. `data_dir` is checked on the real path, so a link to it counts.
    pub fn resolve(&self) -> Result<Resolved, String> {
        let roots = actions::shareable_roots(&self.roots);

        if roots.is_empty() {
            return Err("none of the approved folders can be used".into());
        }

        let mut protect_files = Vec::new();

        if let Some(data_dir) = &self.data_dir {
            // A data folder that cannot be resolved cannot be told apart from a shared one: refuse.
            let data = std::fs::canonicalize(data_dir)
                .map_err(|_| "the app's data folder cannot be resolved".to_owned())?;

            if roots.iter().any(|root| data.starts_with(root)) {
                return Err(
                    "an approved folder contains the app's data folder, which holds the person's settings and keys"
                        .into(),
                );
            }

            protect_files.push(data.join("device.json"));
        }

        Ok(Resolved {
            roots,
            shell: ShellSettings {
                allow_unsandboxed: self.shell.allow_unsandboxed,
                network: self.shell.network,
            },
            // What only the first-party agent's tool path turns on (S1s).
            confinement: Confinement {
                clear_env: true,
                hide_processes: true,
                protect_files: Some(protect_files),
                refuse_hard_links: true,
                ..Confinement::default()
            },
        })
    }
}

/// `path` (a `PATH` value) without the entries a folder could use to put its own programs first: every relative entry
/// (an empty one means the current folder) and every entry inside an approved folder. What is left is absolute and
/// outside the folders the model can write, so the agent's own `git` and the tools' commands never start a program the
/// folder supplied. When nothing is left the system's own folders are used.
pub fn clean_path(path: &std::ffi::OsStr, roots: &[PathBuf]) -> std::ffi::OsString {
    let inside = |entry: &Path| {
        roots.iter().any(|root| {
            entry.starts_with(root)
                || std::fs::canonicalize(entry).is_ok_and(|real| real.starts_with(root))
        })
    };
    let kept: Vec<PathBuf> = std::env::split_paths(path)
        .filter(|entry| entry.is_absolute() && !inside(entry))
        .collect();

    match std::env::join_paths(&kept) {
        Ok(joined) if !kept.is_empty() => joined,
        _ if cfg!(windows) => r"C:\Windows\System32;C:\Windows".into(),
        _ => "/usr/bin:/bin".into(),
    }
}

/// serde's error kind without its text, which could quote the policy.
pub(crate) fn error_kind(error: &serde_json::Error) -> &'static str {
    match error.classify() {
        serde_json::error::Category::Io => "unreadable",
        serde_json::error::Category::Syntax => "not JSON",
        serde_json::error::Category::Data => "a field is wrong or unknown",
        serde_json::error::Category::Eof => "cut short",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_dir::TestDir;

    fn json(roots: &[&Path]) -> String {
        serde_json::json!({ "roots": roots, "dataDir": null }).to_string()
    }

    #[test]
    fn a_missing_or_doubtful_policy_is_refused() {
        for text in [
            "",
            "{}",
            "not json",
            r#"{"roots":[],"dataDir":null}"#,
            r#"{"roots":["relative/dir"],"dataDir":null}"#,
            r#"{"roots":["/tmp"],"dataDir":null,"extra":1}"#,
            r#"{"roots":["/tmp"],"dataDir":null,"secrets":"env"}"#,
            r#"{"roots":["/tmp"],"dataDir":null,"shell":{"network":"everything"}}"#,
            r#"{"roots":["/tmp"],"dataDir":null,"shell":{"unknown":true}}"#,
            // A missing dataDir is an error, not a check switched off.
            r#"{"roots":["/tmp"]}"#,
        ] {
            assert!(AgentPolicy::parse(text).is_err(), "{text}");
        }
    }

    #[test]
    fn the_error_never_quotes_the_policy() {
        let error = AgentPolicy::parse(r#"{"roots":["/tmp"],"dataDir":null,"sk-secret-value":1}"#)
            .unwrap_err();

        assert!(!error.contains("sk-secret"), "{error}");
    }

    #[test]
    fn a_policy_reads_every_field() {
        let policy = AgentPolicy::parse(
            r#"{"roots":["/a","/b"],"shell":{"allowUnsandboxed":true,"network":"dependencies"},"loginPath":"/usr/bin","secrets":"stdin","dataDir":"/d"}"#,
        )
        .unwrap();

        assert_eq!(policy.roots, ["/a", "/b"]);
        assert!(policy.shell.allow_unsandboxed);
        assert_eq!(policy.shell.network, NetworkTier::Dependencies);
        assert_eq!(policy.login_path.as_deref(), Some("/usr/bin"));
        assert_eq!(policy.secrets, Some(Secrets::Stdin));
    }

    #[test]
    fn a_folder_that_contains_the_apps_data_folder_is_refused() {
        let dir = TestDir::new("policy-userdata");
        let work = dir.join("work");
        let data = work.join("userData");

        std::fs::create_dir_all(&data).unwrap();
        std::fs::write(data.join("device.json"), "{}").unwrap();

        let with_data = |roots: &[&Path], data: &Path| {
            let mut policy = AgentPolicy::parse(&json(roots)).unwrap();

            policy.data_dir = Some(data.to_string_lossy().into_owned());
            policy.resolve()
        };

        // The shared folder holds the data folder: refused. A link to it counts, and so does the folder itself.
        assert!(with_data(&[&work], &data)
            .unwrap_err()
            .contains("data folder"));
        assert!(with_data(&[&data], &data).is_err());

        #[cfg(unix)]
        {
            let link = dir.join("link");

            std::os::unix::fs::symlink(&data, &link).unwrap();
            assert!(with_data(&[&work], &link).is_err());
        }

        // A data folder elsewhere is fine, and its settings file is then protected.
        let elsewhere = TestDir::new("policy-userdata-elsewhere");
        let resolved = with_data(&[&work], &elsewhere.join("")).unwrap();

        assert!(resolved
            .confinement
            .protect_files
            .unwrap()
            .iter()
            .any(|file| file.ends_with("device.json")));
    }
}
