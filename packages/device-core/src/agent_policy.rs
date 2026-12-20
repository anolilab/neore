//! The policy field of the first-party agent: what its tools may reach, as one value that the core (which builds it
//! from the person's settings, S1c) and the agent (which parses it) both read from this one definition.
//!
//! It is the only source of the agent's folders and shell settings. The model and the folder cannot influence it: it
//! travels as an argument of the process (`neore-host agent --policy <json>`), set by whoever starts the agent, and
//! holds no secret. **A missing or invalid policy makes every tool refuse** (fail closed): [`AgentPolicy::parse`]
//! refuses an unknown field, a missing `dataDir`, a wrong type, a name it does not know and an empty list of folders, and
//! [`resolve`] refuses a policy none of whose folders is shareable.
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

        if policy.roots.is_empty() || policy.roots.len() > MAX_ROOTS {
            return Err("the policy names no approved folder, or too many".into());
        }

        if policy
            .roots
            .iter()
            .chain(policy.data_dir.iter())
            .any(|path| !Path::new(path).is_absolute() || path.contains('\0'))
        {
            return Err("the policy has a folder that is not an absolute path".into());
        }

        Ok(policy)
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

            if roots
                .iter()
                .any(|root| crate::protect::is_below(&data, root))
            {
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
                // PowerShell on Windows; `sh` elsewhere ignores it.
                dialect: crate::shell::Dialect::PowerShell,
                // A command that cannot be put in a job that ends it with its tree is not run (Windows).
                require_job: true,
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
            crate::protect::is_below(entry, root)
                || std::fs::canonicalize(entry)
                    .is_ok_and(|real| crate::protect::is_below(&real, root))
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
fn error_kind(error: &serde_json::Error) -> &'static str {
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
        let tmp = absolute("tmp");
        let mut cases = vec![
            "".to_owned(),
            "{}".to_owned(),
            "not json".to_owned(),
            r#"{"roots":[],"dataDir":null}"#.to_owned(),
            r#"{"roots":["relative/dir"],"dataDir":null}"#.to_owned(),
            // A missing dataDir is an error, not a check switched off.
            serde_json::json!({ "roots": [&tmp] }).to_string(),
        ];

        for extra in [
            serde_json::json!({ "extra": 1 }),
            serde_json::json!({ "secrets": "env" }),
            serde_json::json!({ "shell": { "network": "everything" } }),
            serde_json::json!({ "shell": { "unknown": true } }),
        ] {
            let mut policy = serde_json::json!({ "roots": [&tmp], "dataDir": null });

            policy
                .as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            cases.push(policy.to_string());
        }

        // The control: without the extra field the same policy is accepted, so each refusal above is for its extra.
        assert!(AgentPolicy::parse(
            &serde_json::json!({ "roots": [&tmp], "dataDir": null }).to_string()
        )
        .is_ok());

        for text in cases {
            assert!(AgentPolicy::parse(&text).is_err(), "{text}");
        }
    }

    #[test]
    fn the_error_never_quotes_the_policy() {
        let text = serde_json::json!({ "roots": [absolute("tmp")], "dataDir": null, "sk-secret-value": 1 }).to_string();
        let error = AgentPolicy::parse(&text).unwrap_err();

        assert!(
            error.contains("unknown"),
            "the refusal should be for the unknown field: {error}"
        );
        assert!(!error.contains("sk-secret"), "{error}");
    }

    /// An absolute path on this platform: `/a` on Unix, `C:\a` on Windows.
    fn absolute(name: &str) -> String {
        if cfg!(windows) {
            format!(r"C:\{name}")
        } else {
            format!("/{name}")
        }
    }

    #[test]
    fn a_policy_reads_every_field() {
        let (a, b, d) = (absolute("a"), absolute("b"), absolute("d"));
        let login_path = absolute("bin");
        let text = serde_json::json!({
            "roots": [a, b],
            "shell": { "allowUnsandboxed": true, "network": "dependencies" },
            "loginPath": login_path,
            "secrets": "stdin",
            "dataDir": d,
        })
        .to_string();
        let policy = AgentPolicy::parse(&text).unwrap();

        assert_eq!(policy.roots, [a, b]);
        assert!(policy.shell.allow_unsandboxed);
        assert_eq!(policy.shell.network, NetworkTier::Dependencies);
        assert_eq!(policy.login_path.as_deref(), Some(login_path.as_str()));
        assert_eq!(policy.secrets, Some(Secrets::Stdin));
        assert_eq!(policy.data_dir.as_deref(), Some(d.as_str()));
    }

    #[test]
    fn the_agents_tools_ask_for_powershell_where_there_is_a_choice() {
        let dir = TestDir::new("policy-dialect").canonical();
        let resolved = AgentPolicy::parse(&json(&[&dir]))
            .unwrap()
            .resolve()
            .unwrap();

        assert_eq!(
            resolved.confinement.dialect,
            crate::shell::Dialect::PowerShell
        );
        assert_eq!(
            crate::actions::Confinement::default().dialect,
            crate::shell::Dialect::Native,
            "the chat-side tools keep `cmd`"
        );
    }

    /// `(text, accepted)`: a root or data folder is a whole path, or the policy is refused.
    #[cfg(windows)]
    #[test]
    fn a_policy_takes_whole_windows_paths_only() {
        for (path, accepted) in [
            (r"C:\work", true),
            (r"c:/work", true),
            (r"\\?\C:\work", true),
            (r"\work", false),
            ("C:work", false),
            ("work", false),
            (r"..\work", false),
        ] {
            let text = serde_json::json!({ "roots": [path], "dataDir": null }).to_string();

            assert_eq!(AgentPolicy::parse(&text).is_ok(), accepted, "{path}");
        }
    }

    /// The app's data folder is judged by its real path: in another letter case, with slashes, through a junction, or in
    /// its verbatim or ordinary form, a root that holds it is refused.
    #[cfg(windows)]
    #[test]
    fn every_spelling_of_a_data_folder_inside_a_root_is_refused() {
        let dir = TestDir::new("policy-userdata-windows").canonical();
        let work = dir.join("work");
        let data = work.join("userData");

        std::fs::create_dir_all(&data).unwrap();
        std::fs::write(data.join("device.json"), "{}").unwrap();

        let junction = dir.join("jct");
        let made = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(crate::winpath::plain(&junction))
            .arg(crate::winpath::plain(&data))
            .output()
            .unwrap();

        assert!(made.status.success(), "mklink /J failed: {made:?}");

        let plain = crate::winpath::plain(&data).to_string_lossy().into_owned();

        for spelling in [
            data.to_string_lossy().into_owned(),
            plain.clone(),
            plain.to_uppercase(),
            plain.to_lowercase(),
            plain.replace('\\', "/"),
            junction.to_string_lossy().into_owned(),
        ] {
            let mut policy = AgentPolicy::parse(&json(&[&work])).unwrap();

            policy.data_dir = Some(spelling.clone());

            assert!(
                policy.resolve().is_err(),
                "a root that holds the data folder was accepted when the folder was spelled {spelling}"
            );
        }

        // A data folder elsewhere is fine, and its settings file is then protected.
        let elsewhere = TestDir::new("policy-userdata-windows-elsewhere").canonical();
        let mut policy = AgentPolicy::parse(&json(&[&work])).unwrap();

        policy.data_dir = Some(elsewhere.to_string_lossy().into_owned());
        assert!(policy.resolve().is_ok());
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
