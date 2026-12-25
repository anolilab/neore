//! Starting one command in the confinement, the agent's side: [`wrap`] turns the program, its arguments and environment and the
//! policy into a launch file, and `neore-host confine-run <launch file>` ([`super::launcher`]) starts it.
//!
//! The standard library cannot start a process with `PROC_THREAD_ATTRIBUTE_SECURITY_ENVIRONMENT` or a capability list, so the
//! agent starts a small process of its own kind and that process starts the tool. It also means a failure of the container's
//! calls costs one command and not the agent.
//!
//! **Where the launch file lives.** In `<data folder>/confine/launch/`, a folder of the agent's own that the policy keeps out of
//! every approved folder (a shared folder that holds the app's data folder is refused; this checks it again, since the launcher
//! is unconfined and does what the file says): the file names the program the launcher will start and the specification it will
//! start it under, so a confined command that could rewrite it between its writing and its reading would choose its own
//! confinement. The system's temp folder is no such place: an approved folder may contain it.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Command;

use serde::{Deserialize, Serialize};

use super::tree::{self, COMMAND_BOUNDS};
use super::win::{ContainerApi, Disk};
use super::{session, spec, tier, Tier, Wrapped};
use crate::sandbox::{NetworkTier, Policy};
use crate::shell::TempDir;
use crate::winpath;

/// What the launcher starts the program under.
#[derive(Serialize, Deserialize)]
#[serde(tag = "tier", rename_all = "snake_case")]
pub(super) enum Mechanism {
    /// The operating system's process container, from the specification in a file beside the launch file.
    Container { spec: PathBuf },
    /// An AppContainer of the session's profile, with the internet capability when the person's network setting is "everything".
    AppContainer { sid: String, internet: bool },
}

/// The launch file: what to start and how.
#[derive(Serialize, Deserialize)]
pub(super) struct LaunchFile {
    #[serde(flatten)]
    pub mechanism: Mechanism,
    pub cwd: String,
    pub program: String,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
}

fn text(value: &std::ffi::OsStr, what: &str) -> Result<String, String> {
    value
        .to_str()
        .map(str::to_owned)
        .ok_or_else(|| format!("{what} is not valid Unicode, which a confined start cannot carry"))
}

/// A path as the specification names it: the ordinary form (`winpath::plain`; one over 240 characters or with a trailing dot or
/// space keeps its `\\?\` prefix, a form the process container was not measured with), valid Unicode, one kind of separator.
fn spec_path(path: &Path) -> Result<String, String> {
    winpath::plain(path)
        .to_str()
        // A home folder joined with `.cargo/bin` reads `C:\Users\x\.cargo/bin`.
        .map(|text| text.replace('/', "\\"))
        .ok_or_else(|| {
            format!(
                "the name {} is not valid Unicode, which the process container cannot be told (rename it, or turn off \"Require sandbox\")",
                path.to_string_lossy()
            )
        })
}

/// The container's specification for one command: the approved folders (and the run's private folder) read and write, the
/// read-only folders that exist, the deny list from a walk of the approved folders made now, and the network.
fn container_spec(policy: &Policy, internet: bool) -> Result<spec::Spec, String> {
    let mut deny = Vec::new();
    let mut frozen = Vec::new();
    let mut visited = 0;

    for root in &policy.writable {
        let found = tree::names(&Disk, root, COMMAND_BOUNDS, visited)?;

        visited += found.visited;
        frozen.extend(found.read_only_folders(root));
        deny.extend(found.denied.into_iter().map(|(path, _)| path));
    }

    tell_about(&frozen);

    Ok(spec::Spec {
        minor: ContainerApi::load()?.minor()?,
        read_write: policy
            .writable
            .iter()
            .map(|path| spec_path(path))
            .collect::<Result<_, _>>()?,
        // The toolchain folders, and the folders that hold a denied path, which a command may read and not change (see
        // [`tree::Found::read_only_folders`]): the folders are listed read-only inside the read-write approved folder.
        read_only: policy
            .readable
            .iter()
            .filter(|path| path.is_dir())
            .chain(&frozen)
            .map(|path| spec_path(path))
            .collect::<Result<_, _>>()?,
        deny: deny
            .iter()
            .map(|path| spec_path(path))
            .collect::<Result<_, _>>()?,
        network_allowed: internet,
    })
}

/// Says once per session, on the agent's standard error, which folders hold linked files and are read-only for commands: the cost
/// of the rule, and what the model's failed writes there come from.
fn tell_about(frozen: &[PathBuf]) {
    static TOLD: std::sync::Mutex<Vec<PathBuf>> = std::sync::Mutex::new(Vec::new());

    let mut told = TOLD
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let new: Vec<&PathBuf> = frozen.iter().filter(|path| !told.contains(path)).collect();

    if new.is_empty() {
        return;
    }

    let names: Vec<String> = new
        .iter()
        .take(5)
        .map(|path| {
            path.file_name()
                .map_or_else(|| path.to_string_lossy(), |name| name.to_string_lossy())
                .into_owned()
        })
        .collect();

    eprintln!(
        "neore-host agent: confinement: {} folders hold linked files and are read-only for commands: {}{}",
        new.len(),
        names.join(", "),
        if new.len() > names.len() { ", ..." } else { "" }
    );

    told.extend(new.into_iter().cloned());
}

/// The folder the launch files go in, made if it is not there, after checking that no approved folder holds it.
pub(super) fn launch_folder(policy: &Policy) -> Result<PathBuf, String> {
    let folder = super::config()?.data_dir.join("confine").join("launch");

    std::fs::create_dir_all(&folder)
        .map_err(|error| format!("the confinement's launch folder could not be made: {error}"))?;

    let real = std::fs::canonicalize(&folder).map_err(|error| {
        format!("the confinement's launch folder could not be resolved: {error}")
    })?;

    if let Some(root) = policy.writable.iter().find(|root| real.starts_with(root)) {
        return Err(format!(
            "the approved folder {} holds the app's data folder, where the confinement keeps what a command must not be able to change",
            root.display()
        ));
    }

    Ok(real)
}

/// What the launcher needs to start `target` confined by `policy`, written to a private folder: `neore-host confine-run <file>`
/// is what the caller starts, with the run's own pipes.
pub(super) fn wrap(target: &Command, policy: &Policy, cwd: &Path) -> Result<Wrapped, String> {
    let config = super::config()?;
    let files = TempDir::new_in(&launch_folder(policy)?, "run")?;
    let internet = policy.network == NetworkTier::On;
    let program = text(target.get_program(), "the program")?;
    let args = target
        .get_args()
        .map(|argument| text(argument, "an argument"))
        .collect::<Result<Vec<_>, _>>()?;
    let env = target
        .get_envs()
        .filter_map(|(name, value)| Some((name, value?)))
        .map(|(name, value)| Ok((text(name, "a variable name")?, text(value, "a variable")?)))
        .collect::<Result<Vec<_>, String>>()?;
    let mechanism = match tier() {
        Tier::Container => {
            let path = files.path().join("spec.bin");

            std::fs::write(&path, spec::encode(&container_spec(policy, internet)?))
                .map_err(|error| format!("the specification could not be written: {error}"))?;

            Mechanism::Container { spec: path }
        }
        Tier::AppContainer => {
            let sid = session::ensure(policy)?;

            // A folder out of the container's reach is refused here, once the session has done what it can for it and before the shell is
            // started into one that would only fail to enter it: judged from the descriptors as they are **now**.
            if super::preflight() {
                if let Some(why) = session::entry_problem(cwd) {
                    return Err(why);
                }
            }

            Mechanism::AppContainer { sid, internet }
        }
        Tier::Refused => return Err(super::decision().summary()),
    };
    let launch = LaunchFile {
        mechanism,
        cwd: text(winpath::plain(cwd).as_os_str(), "the folder")?,
        program,
        args,
        env,
    };
    let file = files.path().join("launch.json");

    std::fs::write(
        &file,
        serde_json::to_vec(&launch).map_err(|error| error.to_string())?,
    )
    .map_err(|error| format!("the launch file could not be written: {error}"))?;

    Ok(Wrapped {
        launcher: config.launcher.clone(),
        args: vec![OsString::from("confine-run"), file.into_os_string()],
        files,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_launch_file_names_its_mechanism_once_and_reads_back() {
        for mechanism in [
            Mechanism::Container {
                spec: PathBuf::from(r"C:\data\spec.bin"),
            },
            Mechanism::AppContainer {
                sid: "S-1-15-2-1-2-3-4-5-6-7".into(),
                internet: true,
            },
        ] {
            let file = LaunchFile {
                mechanism,
                cwd: r"C:\work".into(),
                program: r"C:\Windows\System32\cmd.exe".into(),
                args: vec!["/C".into(), "echo".into()],
                env: vec![("A".into(), "b".into())],
            };
            let json = serde_json::to_string(&file).unwrap();
            let back: LaunchFile = serde_json::from_str(&json).unwrap();

            assert_eq!(serde_json::to_string(&back).unwrap(), json);
        }
    }

    #[test]
    fn a_launch_file_with_an_invalid_combination_does_not_read() {
        for bad in [
            r#"{"tier":"container","cwd":"C:\\","program":"p","args":[],"env":[]}"#,
            r#"{"tier":"appcontainer","spec":"x","cwd":"C:\\","program":"p","args":[],"env":[]}"#,
            r#"{"tier":"nope","cwd":"C:\\","program":"p","args":[],"env":[]}"#,
            r#"{"cwd":"C:\\","program":"p","args":[],"env":[]}"#,
        ] {
            assert!(serde_json::from_str::<LaunchFile>(bad).is_err(), "{bad}");
        }
    }
}
