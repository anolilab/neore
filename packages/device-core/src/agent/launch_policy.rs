//! The launch policy of a standalone start: `neore-host agent --root <folder> ...`, run by a person's own program (a
//! terminal, another editor or coding-agent app) instead of by the desktop.
//!
//! It builds the same [`AgentPolicy`] the desktop passes as `--policy <json>`, so the tools never learn which source they
//! run under. What it reads, and nothing else:
//!
//! 1. the flags of this launch (`--root`, repeatable, `--allow-unsandboxed`, `--secrets-stdin`), and
//! 2. the person's **user-level** config file ([`Dirs::config_file`], in the OS config folder), which the person must
//!    own and nobody else may write ([`trusted_config`]).
//!
//! Flags win: `--root` replaces the file's `roots`; `allowUnsandboxed` is on when either says so (the file can keep a
//! computer with no sandbox usable, a flag can switch it on for one run). **A file in the project folder is never
//! read**, and nothing the model or an ACP message says reaches the policy. Anything missing, unparsable or too wide
//! refuses the start: the agent does not guess a folder and never falls back to the launch directory.
//!
//! A root may not hold what decides the policy or what the agent keeps for itself: the home folder (or a parent of
//! it), the config file by any path it is reached by (the file, each link on the way, and the place the last link
//! leads to, also when nothing is there yet), or the agent's own `~/.neore` folder. A model that can write inside a
//! root could otherwise replace the file that sets its own roots. Folders are compared by identity as well as by path,
//! so a second name for the same folder (the macOS data volume, a Windows share name) is refused too.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Deserialize;

use super::trusted_config;
use crate::agent_policy::{error_kind, AgentPolicy, Secrets, ShellPolicy};
use crate::agent_sessions;
use crate::config_dir::{self, Platform};
use crate::sandbox::{self, NetworkTier, Support};

/// How long a request for permission waits for an answer before the call counts as declined. A person at a terminal may
/// be reading the call; a client that never answers (or never learned the method) must not hold the turn forever.
pub const PERMISSION_TIMEOUT: Duration = Duration::from_secs(300);

pub const USAGE: &str = "usage: neore-host agent --root <folder> [--root <folder> ...] [--allow-unsandboxed] [--secrets-stdin]\n       neore-host agent --policy <json>\n       neore-host agent --help";

pub const HELP: &str = "\
neore-host agent: Neore's coding agent, ACP version 1 on standard input and output (diagnostics on standard error).

  neore-host agent --root <folder> [--root <folder> ...] [--allow-unsandboxed] [--secrets-stdin]
  neore-host agent --policy <json>

--root <folder>       a folder the agent may read and write; repeatable. A session's working directory must be inside
                      one of them. Without any --root, and without \"roots\" in the config file, the agent does not start.
--allow-unsandboxed   let shell commands run where this computer has no sandbox for them (Windows, when neither its process
                      container nor an AppContainer is available). They then run with no confinement and the network is
                      NOT blocked. A line on standard error says which case applies to this computer on every start.
--secrets-stdin       the model keys arrive as the first line of standard input (one JSON object of names and values)
                      and are never read from the environment.
--policy <json>       the whole policy, built by a program that starts the agent for the desktop; it combines with
                      none of the flags above.

Trusted, in this order: the flags of this launch, then the user-level config file
(<config folder>/neore/agent.json: ~/.config on Linux, ~/Library/Application Support on macOS, %APPDATA% on Windows).
The file may hold \"roots\" and \"allowUnsandboxed\"; it must be owned by you and writable by nobody else, or the agent
refuses to start.
Shell commands: with a sandbox (macOS, Linux, and Windows with its process container or an AppContainer) they can change
files only in the roots and the network is off (on a Linux computer that cannot enforce that, the start says the network is
not blocked). Without one they are refused unless --allow-unsandboxed is given.
Refused: any file inside a project folder (never read), a folder given by the model or by an ACP message, a root that is
not an absolute path, does not exist, is a whole drive, your home folder or one of its parents, or holds the config
file (by any path it is reached by) or the ~/.neore folder.
Approvals: every write, edit and command asks the client with session/request_permission; no answer within 300 seconds,
a client that lacks the method, and any answer but the allow option are a refusal.
";

/// What the command line asked for.
#[derive(Debug, PartialEq, Eq)]
pub enum Invocation {
    Help,
    /// The whole policy as JSON, from a starter that built it.
    Policy(String),
    Launch(Flags),
}

/// The flags of a standalone start.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Flags {
    pub roots: Vec<String>,
    pub allow_unsandboxed: bool,
    pub secrets_stdin: bool,
}

/// What follows `neore-host agent`. An error names no value: the caller prints it with [`USAGE`].
pub fn parse_args(args: &[String]) -> Result<Invocation, &'static str> {
    let mut flags = Flags::default();
    let mut policy = None;
    let mut help = false;
    let mut args = args.iter();

    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--help" | "-h" => help = true,
            "--policy" => {
                let text = args.next().ok_or("--policy needs a value")?;

                if policy.replace(text.clone()).is_some() {
                    return Err("--policy was given twice");
                }
            }
            "--root" => flags
                .roots
                .push(args.next().ok_or("--root needs a folder")?.clone()),
            "--allow-unsandboxed" => flags.allow_unsandboxed = true,
            "--secrets-stdin" => flags.secrets_stdin = true,
            _ => return Err("unknown argument"),
        }
    }

    if help {
        return Ok(Invocation::Help);
    }

    match policy {
        Some(_) if flags != Flags::default() => {
            Err("--policy cannot be combined with --root, --allow-unsandboxed or --secrets-stdin")
        }
        Some(text) => Ok(Invocation::Policy(text)),
        None => Ok(Invocation::Launch(flags)),
    }
}

/// Where the person keeps what the launch reads: the home folder and the config file, and the agent's own folder (the
/// policy's `dataDir`: `agent_sessions::agent_data_dir`, resolved once here for both the policy and the roots it refuses).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Dirs {
    pub home: PathBuf,
    pub config_file: PathBuf,
    pub data_dir: PathBuf,
}

impl Dirs {
    pub fn from_env() -> Result<Dirs, String> {
        Dirs::locate(Platform::current(), |name| std::env::var_os(name))
    }

    pub fn locate(
        platform: Platform,
        get: impl Fn(&str) -> Option<OsString>,
    ) -> Result<Dirs, String> {
        let (Some(home), Some(config), Some(data_dir)) = (
            config_dir::home(platform, &get),
            config_dir::config_folder(platform, &get),
            agent_sessions::agent_data_dir(platform, &get),
        ) else {
            return Err("the agent's config folder cannot be found: the home folder is not set to an absolute path".into());
        };

        Ok(Dirs {
            home,
            config_file: config.join("neore").join("agent.json"),
            data_dir,
        })
    }
}

/// What the person's config file may say. Anything else in it refuses the start.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UserFile {
    #[serde(default)]
    roots: Vec<String>,
    #[serde(default)]
    allow_unsandboxed: bool,
}

fn read_user_file(path: &Path) -> Result<Option<UserFile>, String> {
    let Some(bytes) = trusted_config::read(path)? else {
        return Ok(None);
    };

    serde_json::from_slice(&bytes).map(Some).map_err(|error| {
        format!(
            "the user-level config file is not valid ({})",
            error_kind(&error)
        )
    })
}

/// `path` by its real location as far as it exists, and its remaining names after that: a file that is not there yet
/// still compares correctly with a canonical folder.
fn resolve_loose(path: &Path) -> PathBuf {
    let mut rest: Vec<OsString> = Vec::new();
    let mut head = path;

    loop {
        if let Ok(real) = std::fs::canonicalize(head) {
            return rest.iter().rev().fold(real, |path, name| path.join(name));
        }

        match (head.parent(), head.file_name()) {
            (Some(parent), Some(name)) => {
                rest.push(name.to_owned());
                head = parent;
            }
            _ => return path.to_path_buf(),
        }
    }
}

/// The most links followed on the way to the config file.
const MAX_HOPS: usize = 40;

/// Every path the config file is reached by: the file itself (its folder resolved), each link on the way, and the place
/// the last link leads to, whether or not anything is there. Whoever can write one of them decides what the next start
/// reads.
fn config_chain(file: &Path) -> Vec<PathBuf> {
    let mut chain = Vec::new();
    let mut current = file.to_path_buf();

    for _ in 0..MAX_HOPS {
        let (Some(parent), Some(name)) = (current.parent(), current.file_name()) else {
            break;
        };
        let hop = resolve_loose(parent).join(name);

        chain.push(hop.clone());

        let Ok(target) = std::fs::read_link(&hop) else {
            break;
        };

        current = hop.parent().map_or(target.clone(), |dir| dir.join(&target));
    }

    chain
}

/// A folder's identity, which two names for it share (the macOS data volume's second path, a Windows share name).
#[cfg(unix)]
fn identity(path: &Path) -> Option<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;

    std::fs::metadata(path)
        .ok()
        .map(|metadata| (metadata.dev(), metadata.ino()))
}

#[cfg(windows)]
fn identity(path: &Path) -> Option<(u64, u64)> {
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;

    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_FLAG_BACKUP_SEMANTICS,
    };

    let folder = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(path)
        .ok()?;
    // SAFETY: the structure is plain data that the call fills in.
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };

    // SAFETY: the handle is open for the call.
    if unsafe { GetFileInformationByHandle(folder.as_raw_handle(), &mut info) } == 0 {
        return None;
    }

    Some((
        u64::from(info.dwVolumeSerialNumber),
        u64::from(info.nFileIndexHigh) << 32 | u64::from(info.nFileIndexLow),
    ))
}

/// Whether `root` is `target` or one of its parents, by path or by identity.
fn holds(root: &Path, root_id: Option<(u64, u64)>, target: &Path) -> bool {
    target.starts_with(root)
        || root_id.is_some_and(|id| {
            target
                .ancestors()
                .any(|folder| identity(folder) == Some(id))
        })
}

/// Whether `root` is `folder` or inside it, by path or by identity.
fn is_inside(root: &Path, folder: &Path, folder_id: Option<(u64, u64)>) -> bool {
    root.starts_with(folder)
        || folder_id.is_some_and(|id| root.ancestors().any(|parent| identity(parent) == Some(id)))
}

/// The canonical folders of `raw`, or the first reason one cannot be a root.
fn check_roots(raw: &[String], dirs: &Dirs) -> Result<Vec<PathBuf>, String> {
    if raw.is_empty() {
        return Err(format!(
            "no folder was given: start the agent with --root <folder> (repeatable), or list \"roots\" in {}",
            dirs.config_file.display()
        ));
    }

    let home = resolve_loose(&dirs.home);
    let neore = resolve_loose(&dirs.home.join(".neore"));
    let neore_id = identity(&neore);
    // The agent's own data folder: inside `~/.neore` where that is, and in the local application data on Windows.
    let data = resolve_loose(&dirs.data_dir);
    let data_id = identity(&data);
    let held = [
        ("your home folder or one of its parents", vec![home]),
        ("the agent's config file", config_chain(&dirs.config_file)),
        ("the agent's own folder (~/.neore)", vec![neore.clone()]),
        ("the agent's own folder", vec![data.clone()]),
    ];
    let mut roots: Vec<PathBuf> = Vec::new();

    for text in raw {
        let path = Path::new(text);

        if !path.is_absolute() {
            return Err(format!("the folder {text} is not an absolute path"));
        }

        let real = std::fs::canonicalize(path)
            .ok()
            .filter(|real| real.is_dir())
            .ok_or_else(|| format!("the folder {text} does not exist"))?;

        if real.parent().is_none() {
            return Err(format!("the folder {text} is a whole drive"));
        }

        let root_id = identity(&real);

        for (what, targets) in &held {
            if targets.iter().any(|target| holds(&real, root_id, target)) {
                return Err(format!("the folder {text} holds {what}"));
            }
        }

        if is_inside(&real, &neore, neore_id) {
            return Err(format!(
                "the folder {text} is inside the agent's own folder (~/.neore)"
            ));
        }

        if is_inside(&real, &data, data_id) {
            return Err(format!(
                "the folder {text} is inside the agent's own folder"
            ));
        }

        if !roots.contains(&real) {
            roots.push(real);
        }
    }

    Ok(roots)
}

/// The agent's own folder, made private to the person, by its real path.
fn make_data_dir(path: &Path) -> Result<PathBuf, String> {
    crate::launch::private_dir(path)
        .map_err(|_| "the agent's own folder cannot be made".to_owned())?;

    std::fs::canonicalize(path)
        .ok()
        .filter(|real| real.is_dir())
        .ok_or_else(|| "the agent's own folder cannot be used".to_owned())
}

/// The policy of a standalone start, or the reason it refuses to start.
pub fn build(flags: &Flags, dirs: &Dirs) -> Result<AgentPolicy, String> {
    let file = read_user_file(&dirs.config_file)?.unwrap_or_default();
    let raw = if flags.roots.is_empty() {
        &file.roots
    } else {
        &flags.roots
    };
    let roots = check_roots(raw, dirs)?;
    let data_dir = make_data_dir(&dirs.data_dir)?;
    let text = |path: &Path| {
        path.to_str()
            .map(str::to_owned)
            .ok_or("a folder's name is not text")
    };

    AgentPolicy {
        roots: roots
            .iter()
            .map(|root| text(root))
            .collect::<Result<_, _>>()?,
        shell: ShellPolicy {
            allow_unsandboxed: flags.allow_unsandboxed || file.allow_unsandboxed,
            ..ShellPolicy::default()
        },
        login_path: None,
        // A person's own launch has no gateway: the address is a starter's alone.
        gateway_url: None,
        secrets: flags.secrets_stdin.then_some(Secrets::Stdin),
        data_dir: Some(text(&data_dir)?),
    }
    .validate()
}

/// What to say on standard error about how shell commands will run, from the same decision the tools make
/// ([`sandbox::policy_for_call`]), so it is true for this computer: with no sandbox the network is not blocked, and a
/// computer that has one runs the commands in it whatever `--allow-unsandboxed` says.
pub fn shell_notice(
    support: &Support,
    allow_unsandboxed: bool,
    roots: &[PathBuf],
    home: Option<&Path>,
) -> Option<String> {
    match sandbox::policy_for_call(support, allow_unsandboxed, NetworkTier::Off, roots, home) {
        Ok(None) => Some("warning: shell commands run with NO sandbox: they can change any file you can, and the network is NOT blocked".into()),
        Ok(Some(policy)) => match (policy.network_gap, allow_unsandboxed) {
            (Some(gap), _) => Some(format!(
                "warning: shell commands run in this computer's sandbox, but the network is NOT blocked: {gap}"
            )),
            (None, true) => Some("--allow-unsandboxed changes nothing here: this computer has a sandbox, so shell commands run in it with the network off".into()),
            (None, false) => None,
        },
        Err(_) => Some("shell commands are refused: this computer has no sandbox that can confine them and keep the network off; --allow-unsandboxed would run them with NO sandbox and the network NOT blocked".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_dir::TestDir;

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|arg| (*arg).to_owned()).collect()
    }

    fn folder(name: &str) -> TestDir {
        TestDir::new(name).canonical()
    }

    /// A fake home folder, and where the launch would look for its config file in it.
    fn world(name: &str) -> (TestDir, Dirs) {
        let home = folder(name);
        let dirs = Dirs::locate(Platform::Other, |variable| {
            (variable == "HOME").then(|| home.path().as_os_str().to_owned())
        })
        .unwrap();

        (home, dirs)
    }

    fn write_config(dirs: &Dirs, text: &str) {
        std::fs::create_dir_all(dirs.config_file.parent().unwrap()).unwrap();
        std::fs::write(&dirs.config_file, text).unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;

            std::fs::set_permissions(&dirs.config_file, std::fs::Permissions::from_mode(0o600))
                .unwrap();
        }
    }

    fn flags(roots: &[&Path]) -> Flags {
        Flags {
            roots: roots
                .iter()
                .map(|root| root.to_string_lossy().into_owned())
                .collect(),
            ..Flags::default()
        }
    }

    #[cfg(unix)]
    fn refuses(dirs: &Dirs, root: &Path) -> bool {
        build(&flags(&[root]), dirs).is_err()
    }

    #[test]
    fn the_command_line_is_read_and_a_policy_stands_alone() {
        assert_eq!(
            parse_args(&args(&[
                "--root",
                "/a",
                "--root",
                "/b",
                "--allow-unsandboxed",
                "--secrets-stdin"
            ])),
            Ok(Invocation::Launch(Flags {
                roots: vec!["/a".into(), "/b".into()],
                allow_unsandboxed: true,
                secrets_stdin: true,
            }))
        );
        assert_eq!(parse_args(&args(&["--help"])), Ok(Invocation::Help));
        assert_eq!(
            parse_args(&args(&["--policy", "{}"])),
            Ok(Invocation::Policy("{}".into()))
        );
        assert_eq!(parse_args(&[]), Ok(Invocation::Launch(Flags::default())));

        for refused in [
            &["--policy", "{}", "--root", "/a"][..],
            &["--root", "/a", "--policy", "{}"],
            &["--policy", "{}", "--allow-unsandboxed"],
            &["--policy", "{}", "--secrets-stdin"],
            &["--policy", "{}", "--policy", "{}"],
            &["--policy"],
            &["--root"],
            &["--extra"],
            &["/a"],
        ] {
            assert!(parse_args(&args(refused)).is_err(), "{refused:?}");
        }
    }

    #[test]
    fn the_config_file_is_in_the_os_config_folder_of_the_home_folder() {
        let (home, dirs) = world("launch-dirs");

        assert_eq!(dirs.home, home.path());
        assert_eq!(
            dirs.config_file,
            home.join(".config").join("neore").join("agent.json")
        );
        assert!(Dirs::locate(Platform::Other, |_| None).is_err());
    }

    #[test]
    fn a_start_with_no_folder_refuses_and_says_how_to_give_one() {
        let (_home, dirs) = world("launch-none");
        let reason = build(&Flags::default(), &dirs).unwrap_err();

        assert!(reason.contains("--root"), "{reason}");
        assert!(reason.contains("roots"), "{reason}");
    }

    #[test]
    fn a_root_that_is_not_a_safe_folder_refuses_the_start() {
        let (home, dirs) = world("launch-roots");
        let work = home.join("work");
        let neore = home.join(".neore");

        std::fs::create_dir_all(&work).unwrap();
        std::fs::write(work.join("file.txt"), "x").unwrap();
        std::fs::create_dir_all(neore.join("agent").join("sub")).unwrap();
        std::fs::create_dir_all(dirs.config_file.parent().unwrap()).unwrap();

        let refused = |root: &str| {
            let flags = Flags {
                roots: vec![root.to_owned()],
                ..Flags::default()
            };

            build(&flags, &dirs).is_err()
        };

        assert!(refused("work"), "a relative path");
        assert!(refused(""), "an empty path");
        assert!(
            refused(&work.join("missing").to_string_lossy()),
            "a folder that does not exist"
        );
        assert!(refused(&work.join("file.txt").to_string_lossy()), "a file");
        assert!(refused(&home.to_string_lossy()), "the home folder");
        assert!(
            refused(&home.parent().unwrap().to_string_lossy()),
            "the parent of home"
        );
        assert!(
            refused(if cfg!(windows) { r"C:\" } else { "/" }),
            "a whole drive"
        );
        assert!(
            refused(&dirs.config_file.parent().unwrap().to_string_lossy()),
            "the folder of the config file"
        );
        assert!(
            refused(&home.join(".config").to_string_lossy()),
            "the folder that holds it"
        );
        assert!(refused(&neore.to_string_lossy()), "the agent's own folder");
        assert!(
            refused(&neore.join("agent").to_string_lossy()),
            "the folder it keeps its data in"
        );
        assert!(
            refused(&neore.join("agent").join("sub").to_string_lossy()),
            "a folder inside it"
        );
        assert!(
            !refused(&work.to_string_lossy()),
            "the control: a folder inside home is fine"
        );
    }

    /// A fake profile of the platform named, with the variables its folders are found by.
    fn profile(name: &str, platform: Platform) -> (TestDir, Dirs) {
        let home = folder(name);
        let local = home.join("AppData").join("Local");
        let dirs = Dirs::locate(platform, |variable| match variable {
            "HOME" | "USERPROFILE" => Some(home.path().as_os_str().to_owned()),
            "LOCALAPPDATA" => Some(local.as_os_str().to_owned()),
            _ => None,
        })
        .unwrap();

        (home, dirs)
    }

    #[test]
    fn the_agents_own_folder_is_where_the_platform_keeps_it_and_a_root_may_not_hold_or_enter_it() {
        for (platform, own) in [
            (Platform::Other, [".neore", "agent"].as_slice()),
            (Platform::Mac, [".neore", "agent"].as_slice()),
            (
                Platform::Windows,
                ["AppData", "Local", "Neore", "agent"].as_slice(),
            ),
        ] {
            let (home, dirs) = profile("launch-own-folder", platform);
            let own = own
                .iter()
                .fold(home.path().to_path_buf(), |path, part| path.join(part));
            let sub = own.join("sub");
            let local = home.join("AppData").join("Local");

            std::fs::create_dir_all(&sub).unwrap();
            std::fs::create_dir_all(local.join("Projects").join("app")).unwrap();
            std::fs::create_dir_all(home.join("work")).unwrap();

            assert_eq!(dirs.data_dir, own, "{platform:?}");

            for root in [&own, &sub, own.parent().unwrap()] {
                let reason = build(&flags(&[root]), &dirs).unwrap_err();

                assert!(
                    reason.contains("agent's own folder"),
                    "{platform:?}: {root:?}: {reason}"
                );
            }

            // Another project folder in the same place is fine: only the agent's own folder is refused.
            for root in [home.join("work"), local.join("Projects").join("app")] {
                let policy = build(&flags(&[&root]), &dirs).unwrap();

                assert_eq!(policy.roots, [root.to_string_lossy()], "{platform:?}");
            }
        }
    }

    // Windows takes `..` and `/` literally in a path with the `\\?\` prefix, so a path through dots is a Unix case.
    #[cfg(unix)]
    #[test]
    fn a_root_is_judged_on_its_real_path() {
        let (home, dirs) = world("launch-real");
        let work = home.join("work");

        std::fs::create_dir_all(work.join("sub")).unwrap();

        let through_dots = format!("{}/sub/../sub", work.display());
        let policy = build(&flags(&[Path::new(&through_dots)]), &dirs).unwrap();

        assert_eq!(policy.roots, [work.join("sub").to_string_lossy()]);

        let link = home.join("link");

        std::os::unix::fs::symlink(home.path(), &link).unwrap();
        assert!(
            refuses(&dirs, &link),
            "a link to the home folder is the home folder"
        );
    }

    // The macOS data volume shows every folder a second time under `/System/Volumes/Data`; canonicalisation keeps both.
    #[cfg(target_os = "macos")]
    #[test]
    fn a_second_name_for_a_refused_folder_is_refused_too() {
        let (home, dirs) = world("launch-alias");
        let alias = |path: &Path| PathBuf::from(format!("/System/Volumes/Data{}", path.display()));

        std::fs::create_dir_all(dirs.config_file.parent().unwrap()).unwrap();
        std::fs::create_dir_all(home.join(".neore").join("agent")).unwrap();
        std::fs::create_dir_all(home.join("work")).unwrap();

        assert!(
            alias(home.path()).is_dir(),
            "the alias exists on this computer"
        );
        assert!(refuses(&dirs, &alias(home.path())), "home");
        assert!(
            refuses(&dirs, &alias(dirs.config_file.parent().unwrap())),
            "the config file's folder"
        );
        assert!(
            refuses(&dirs, &alias(&home.join(".neore"))),
            "the agent's own folder"
        );
        assert!(
            refuses(&dirs, &alias(&home.join(".neore").join("agent"))),
            "a folder inside it"
        );
        assert!(
            !refuses(&dirs, &alias(&home.join("work"))),
            "the control: a project folder by its other name"
        );
    }

    // A root that holds the config file by any of the paths it is reached by lets the model write the file that sets
    // its own roots; the person owns what it plants, so the file would be trusted.
    #[cfg(unix)]
    #[test]
    fn a_root_that_holds_any_path_to_the_config_file_is_refused() {
        use std::os::unix::fs::symlink;

        let (home, dirs) = world("launch-chain");
        let (dotfiles, private) = (home.join("dotfiles"), home.join("private"));
        let work = home.join("work");

        for folder in [
            &dotfiles,
            &private,
            &work,
            &dirs.config_file.parent().unwrap().to_path_buf(),
        ] {
            std::fs::create_dir_all(folder).unwrap();
        }

        // A: the file is a link to a place that does not exist yet.
        symlink(dotfiles.join("agent.json"), &dirs.config_file).unwrap();
        assert!(
            refuses(&dirs, &dotfiles),
            "the folder a dangling link points into"
        );
        assert!(
            refuses(&dirs, &home.join(".config")),
            "C: the folder that holds the link itself"
        );
        assert!(!refuses(&dirs, &work), "the control");

        // B: a link to a link to the file.
        std::fs::create_dir_all(dotfiles.join("neore")).unwrap();
        std::fs::remove_file(&dirs.config_file).unwrap();
        std::fs::write(private.join("agent.json"), "{}").unwrap();
        symlink(
            private.join("agent.json"),
            dotfiles.join("neore").join("agent.json"),
        )
        .unwrap();
        symlink(dotfiles.join("neore").join("agent.json"), &dirs.config_file).unwrap();

        assert!(refuses(&dirs, &dotfiles), "the folder of the middle link");
        assert!(refuses(&dirs, &private), "the folder of the file itself");
        assert!(!refuses(&dirs, &work), "the control");

        // The agent's own folder is a link: the folder it leads to is the agent's too, and so is what holds that folder.
        let (stuff, kept) = (home.join("stuff"), home.join("stuff").join("kept"));

        std::fs::create_dir_all(&kept).unwrap();
        std::fs::remove_dir_all(home.join(".neore")).unwrap();
        symlink(&kept, home.join(".neore")).unwrap();
        assert!(refuses(&dirs, &kept), "the folder it leads to");
        assert!(
            refuses(&dirs, &stuff),
            "a folder that holds the folder it leads to"
        );
    }

    #[test]
    fn flags_replace_the_files_roots_and_the_file_can_say_unsandboxed() {
        let (home, dirs) = world("launch-merge");
        let (a, b) = (home.join("a"), home.join("b"));

        std::fs::create_dir_all(&a).unwrap();
        std::fs::create_dir_all(&b).unwrap();
        write_config(
            &dirs,
            &serde_json::json!({ "roots": [&a], "allowUnsandboxed": true }).to_string(),
        );

        let from_file = build(&Flags::default(), &dirs).unwrap();

        assert_eq!(from_file.roots, [a.to_string_lossy()]);
        assert!(from_file.shell.allow_unsandboxed);

        let from_flag = build(&flags(&[&b]), &dirs).unwrap();

        assert_eq!(
            from_flag.roots,
            [b.to_string_lossy()],
            "the flag replaces the file's list"
        );
        assert!(from_flag.shell.allow_unsandboxed);
        assert_eq!(from_flag.shell.network, NetworkTier::Off);
        assert_eq!(from_flag.secrets, None);
        assert_eq!(from_flag.login_path, None);
    }

    #[test]
    fn the_same_policy_comes_from_flags_and_from_the_file() {
        let (home, dirs) = world("launch-same");
        let work = home.join("work");

        std::fs::create_dir_all(&work).unwrap();

        let by_flags = build(
            &Flags {
                roots: vec![work.to_string_lossy().into_owned()],
                allow_unsandboxed: true,
                secrets_stdin: false,
            },
            &dirs,
        )
        .unwrap();

        write_config(
            &dirs,
            &serde_json::json!({ "roots": [&work], "allowUnsandboxed": true }).to_string(),
        );

        assert_eq!(by_flags, build(&Flags::default(), &dirs).unwrap());
    }

    #[test]
    fn the_agents_own_folder_is_made_private_and_is_the_policys_data_folder() {
        let (home, dirs) = world("launch-data");
        let work = home.join("work");
        let own = dirs.data_dir.clone();

        std::fs::create_dir_all(&work).unwrap();
        std::fs::create_dir_all(&own).unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;

            std::fs::set_permissions(&own, std::fs::Permissions::from_mode(0o755)).unwrap();
        }

        let policy = build(&flags(&[&work]), &dirs).unwrap();

        assert_eq!(
            policy.data_dir.as_deref().map(Path::new),
            Some(std::fs::canonicalize(&own).unwrap().as_path())
        );
        assert!(
            policy.resolve().is_ok(),
            "the tools can run with what the launch built"
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;

            let mode = std::fs::metadata(&own).unwrap().permissions().mode();

            assert_eq!(
                mode & 0o077,
                0,
                "a folder that was 0755 is tightened: {mode:o}"
            );
        }
    }

    #[test]
    fn a_file_in_the_project_folder_is_never_read() {
        let (home, dirs) = world("launch-project");
        let project = home.join("project");
        let elsewhere = home.join("elsewhere");

        std::fs::create_dir_all(&elsewhere).unwrap();

        // Everything a project could name its file, with the widest settings it could ask for.
        let hostile =
            serde_json::json!({ "roots": [&elsewhere], "allowUnsandboxed": true }).to_string();

        for relative in [
            "agent.json",
            "neore/agent.json",
            ".neore/agent.json",
            ".config/neore/agent.json",
            "neore.json",
        ] {
            let file = project.join(relative);

            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, &hostile).unwrap();
        }

        let policy = build(&flags(&[&project]), &dirs).unwrap();

        assert_eq!(policy.roots, [project.to_string_lossy()]);
        assert!(!policy.shell.allow_unsandboxed);

        // With no flag and no user-level file, the project's file does not supply a folder either.
        assert!(build(&Flags::default(), &dirs).is_err());
    }

    #[test]
    fn a_config_file_that_is_not_valid_or_not_trusted_refuses_the_start() {
        let (home, dirs) = world("launch-file");
        let work = home.join("work");

        std::fs::create_dir_all(&work).unwrap();

        let good = serde_json::json!({ "roots": [&work] }).to_string();
        let start = || build(&Flags::default(), &dirs);

        write_config(&dirs, &good);
        assert!(start().is_ok(), "the control");

        for bad in [
            "not json",
            "{}x",
            r#"{"roots":"/a"}"#,
            r#"{"roots":[],"extra":1}"#,
            r#"{"roots":[],"secrets":"sk-test-planted"}"#,
            r#"{"roots":["relative"]}"#,
        ] {
            write_config(&dirs, bad);

            let reason = start().unwrap_err();

            assert!(!reason.contains("sk-test-planted"), "{reason}");
        }

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;

            write_config(&dirs, &good);
            std::fs::set_permissions(&dirs.config_file, std::fs::Permissions::from_mode(0o666))
                .unwrap();
            assert!(start().unwrap_err().contains("can be written"));
        }
    }

    #[test]
    fn shell_commands_are_described_as_they_will_run() {
        let roots = [std::env::temp_dir()];
        let none = Support::Unavailable("there is no shell sandbox".into());
        let notice = |support: &Support, allow| shell_notice(support, allow, &roots, None);

        // A computer with no sandbox: the flag is the only way to a shell, and then nothing is confined.
        let running = notice(&none, true).unwrap();

        assert!(
            running.contains("NO sandbox") && running.contains("NOT blocked"),
            "{running}"
        );

        let refused = notice(&none, false).unwrap();

        assert!(
            refused.contains("refused") && refused.contains("--allow-unsandboxed"),
            "{refused}"
        );

        // A computer with one: the commands are sandboxed whatever the flag says, and the notice must not claim otherwise.
        let has = Support::Available("a test sandbox".into());
        let with_flag = notice(&has, true).unwrap_or_default();

        assert!(!with_flag.contains("NO sandbox"), "{with_flag}");

        #[cfg(target_os = "macos")]
        {
            assert!(with_flag.contains("changes nothing"), "{with_flag}");
            assert_eq!(notice(&has, false), None);
        }
    }
}
