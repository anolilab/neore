//! A coding agent's terminals (ACP `terminal/create`), run on this computer in the `shell_run` sandbox.
//!
//! The main process asks the person first (a once-only permission request through `acp_permission.rs`, never batched)
//! and then starts the command here. Rust decides the rest, whoever asks: the agent must be approved for the folder,
//! the working folder must be inside it, the command runs in the OS sandbox with the shared folders as the only
//! writable place and the network tier `shell_run` has, and nothing runs where there is no sandbox (the "Require
//! sandbox" setting is not consulted: a terminal is never unsandboxed). The terminal is the caller's to read, kill and
//! release (`shell::Terminal`).
//!
//! A terminal runs for at most `SHELL_MAX_TIMEOUT` (ten minutes, the limit `shell_run` has), then its process group is
//! killed. The exit reports `SIGKILL` as a kill does, so a timeout is not told apart from one. A longer or configurable
//! limit is a product decision that has not been made.

use std::path::{Path, PathBuf};

use serde::Deserialize;
use serde_json::json;

use crate::acp_worktree::{consent_for, git_access, worktree_at};
use crate::actions::{shareable_roots, SHELL_MAX_TIMEOUT};
use crate::agent_env::validate_env_var;
use crate::engine::{now_ms, validate_roots, DeviceState};
use crate::sandbox;
use crate::shell::Terminal;

/// The most output a terminal keeps (its tail), whatever the agent asked for.
pub const MAX_TERMINAL_OUTPUT_BYTES: usize = 64 * 1024;
/// The longest command line a terminal takes, as `shell_run` does.
const MAX_LINE_BYTES: usize = 8000;
/// The most variables an agent may set for one terminal.
const MAX_ENV: usize = 64;

/// What the main process asks for, after the person allowed it.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalRequest {
    pub agent_key: String,
    /// The working folder the agent asked for; the session's folder when absent.
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub env: Vec<(String, String)>,
    /// The session's folder: the one the agent was approved for.
    pub folder: String,
    /// The command line exactly as the person was shown it.
    pub line: String,
    #[serde(default)]
    pub output_byte_limit: Option<u64>,
}

impl DeviceState {
    /// Whether a terminal could start in `folder` here: the folder is shared with this computer's tools, and the sandbox
    /// can run a command there with the settings' network tier. It is what `acp_terminal_start` checks before it spawns,
    /// without the agent's approval (a session opens only for an approved agent, and a start checks that again). The
    /// desktop offers an agent the `terminal` capability only when this is true.
    pub fn acp_terminal_available(&self, folder: &str) -> bool {
        let settings = self.settings();
        let Ok(folders) = validate_roots(&[folder.to_owned()]) else {
            return false;
        };
        let Some(folder) = folders.into_iter().next().map(PathBuf::from) else {
            return false;
        };
        // A worktree is not under a shared folder when its repository is one: it is eligible as its repository's folder is.
        let eligible = worktree_at(&settings, &folder.to_string_lossy()).map_or_else(
            || folder.clone(),
            |root| PathBuf::from(root.consent.folder_path),
        );

        if !shareable_roots(&settings.roots)
            .iter()
            .any(|root| eligible.starts_with(root))
        {
            return false;
        }

        sandbox::policy_for_call(
            &sandbox::support(),
            false,
            settings.shell_network_tier(),
            std::slice::from_ref(&folder),
            sandbox::home().as_deref(),
        )
        .is_ok_and(|policy| policy.is_some())
    }

    /// Plans and starts one terminal. Refused, with nothing started, for an agent not approved for the folder, a working
    /// folder outside it, a variable the agent may not set, or a computer with no sandbox.
    pub fn acp_terminal_start(&self, request: &TerminalRequest) -> Result<Terminal, String> {
        let settings = self.settings();
        let folder = validate_roots(std::slice::from_ref(&request.folder))?
            .pop()
            .ok_or("choose a folder")?;
        let (_pinned, writable) = pin(Path::new(&folder))?;

        // The approved folder, or a registered worktree of one whose switch is on: the one function every site uses.
        let Some(root) = consent_for(&settings, &request.agent_key, &folder) else {
            return Err("that agent is not approved for this folder".into());
        };

        let folder = PathBuf::from(folder);
        let cwd = match request.cwd.as_deref() {
            None | Some("") => folder.clone(),
            Some(cwd) => std::fs::canonicalize(cwd)
                .map_err(|_| "the working folder does not exist".to_owned())?,
        };

        if !cwd.starts_with(&folder) || !cwd.is_dir() {
            return Err("the working folder must be inside the agent's folder".into());
        }

        let line = command_line(&request.line)?;

        if request.env.len() > MAX_ENV {
            return Err("too many variables".into());
        }

        for (name, value) in &request.env {
            validate_env_var(name, value)?;
        }

        let roots = shareable_roots(&settings.roots);
        // A worktree sits beside its repository, outside the shared folder when the repository is the shared folder, so
        // it is eligible as the repository's approved folder is.
        let eligible = if root.worktree.is_some() {
            PathBuf::from(&root.consent.folder_path)
        } else {
            cwd.clone()
        };

        // The command's folder must be one it can write in: a folder the person shares with this computer's tools.
        if !roots.iter().any(|shared| eligible.starts_with(shared)) {
            return Err(
                "the agent's folder is not one of the shared folders, so a terminal cannot run there"
                    .into(),
            );
        }

        // A linked worktree keeps its objects, branches and index in the repository's git directory: those, and no more of
        // it, are writable beside the worktree, and the rest is readable so git can find its configuration.
        let git = match &root.worktree {
            Some(worktree) => Some(git_access(
                &root.consent.folder_path,
                Path::new(&worktree.path),
            )?),
            None => None,
        };
        let support = sandbox::support();
        // The terminal may write only in the folder the person approved for this agent, not in every shared folder: a sibling
        // under the same shared root is not the agent's. The shared roots above decided only whether the folder is eligible.
        let mut agent_roots = vec![writable];

        if let Some(git) = &git {
            agent_roots.extend(git.writable.iter().cloned());
        }

        // `allow_unsandboxed` is false whatever the setting says: where there is no sandbox this refuses.
        let mut policy = sandbox::policy_for_call(
            &support,
            false,
            settings.shell_network_tier(),
            &agent_roots,
            sandbox::home().as_deref(),
        )?
        .ok_or("a terminal runs only in the sandbox, and there is none here")?;

        if let Some(git) = &git {
            policy.readable.push(git.readable.clone());
        }
        let cap = request
            .output_byte_limit
            .map_or(MAX_TERMINAL_OUTPUT_BYTES, |limit| {
                usize::try_from(limit).unwrap_or(usize::MAX)
            })
            .clamp(1, MAX_TERMINAL_OUTPUT_BYTES);
        let terminal = Terminal::start(line, &cwd, &policy, &request.env, cap, SHELL_MAX_TIMEOUT)?;
        let agent_env = settings
            .acp_agents
            .iter()
            .filter(|agent| agent.key == request.agent_key)
            .flat_map(|agent| agent.env.0.values());
        let known: Vec<&str> = request
            .env
            .iter()
            .map(|(_, value)| value)
            .chain(settings.acp_env.0.values())
            .chain(agent_env)
            .map(String::as_str)
            .collect();
        let shown = redact_command(line, &known);

        self.audit(json!({
            "at": now_ms(), "decision": "once", "detail": format!("{shown}\n(in {})", cwd.display()),
            "status": "started", "tool": "acp_terminal",
        }));

        Ok(terminal)
    }
}

/// The command as it runs: only leading whitespace goes, since a trailing space after a backslash is part of the shell
/// argument it ends.
fn command_line(line: &str) -> Result<&str, String> {
    let line = line.trim_start();
    let content = line.trim_end();

    if content.is_empty() || content.len() > MAX_LINE_BYTES {
        return Err("the command is empty or too long".into());
    }

    Ok(line)
}

/// The approved folder opened once, and the path the sandbox's writable rule is built from. On Linux that path is the
/// open descriptor's (`/proc/self/fd/N`), so a folder swapped for a symlink after the check cannot move the rule to the
/// symlink's target, and the descriptor must still name `folder`. On macOS the Seatbelt rule matches the resolved path of
/// each access, so a symlink in its place reaches nothing the canonical `folder` does not already cover.
#[cfg(target_os = "linux")]
pub(crate) fn pin(folder: &Path) -> Result<(Option<std::fs::File>, PathBuf), String> {
    use std::os::fd::AsRawFd;
    use std::os::unix::fs::OpenOptionsExt;

    let changed = || "the agent's folder changed while the terminal was starting".to_owned();
    let dir = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_PATH | libc::O_DIRECTORY)
        .open(folder)
        .map_err(|_| changed())?;
    let link = PathBuf::from(format!("/proc/self/fd/{}", dir.as_raw_fd()));

    if std::fs::read_link(&link).ok().as_deref() != Some(folder) {
        return Err(changed());
    }

    Ok((Some(dir), link))
}

#[cfg(not(target_os = "linux"))]
pub(crate) fn pin(folder: &Path) -> Result<(Option<std::fs::File>, PathBuf), String> {
    Ok((None, folder.to_path_buf()))
}

const REDACTED: &str = "[redacted]";
/// A known value shorter than this is not searched for: it would strike ordinary characters out of the command.
const MIN_KNOWN_SECRET_BYTES: usize = 4;
const SECRET_FLAGS: [&str; 2] = ["-u", "--user"];
const SECRET_NAME_PARTS: [&str; 5] = ["TOKEN", "SECRET", "PASSWORD", "KEY", "CREDENTIAL"];
/// Parts of a flag or header name, each matched inside one of its `-`/`_`-separated words, that mark its value secret.
/// `auth` is matched apart from these so that `--author` stays readable, and only in a flag or header name.
const SECRET_WORD_PARTS: [&str; 6] = ["token", "secret", "password", "passwd", "credential", "key"];
const AUTH_SCHEMES: [&str; 4] = ["bearer", "basic", "token", "digest"];
/// Programs whose `-p` glued to a value (`-pVALUE`) is a password.
const GLUED_PASSWORD_PROGRAMS: [&str; 3] = ["mysql", "mysqldump", "mariadb"];
const COMMAND_SEPARATORS: [&str; 5] = ["&&", "||", ";", "|", "&"];

/// The command line as the audit log keeps it: every known secret value, and the value of each credential-shaped
/// argument (an `Authorization:`-like header, a `Bearer` token, a `--auth-token`-like flag, a `*TOKEN*=`-like assignment,
/// the `-pVALUE` of a MySQL client), is replaced with `[redacted]`. A quoted value spanning several words has each of
/// its words replaced.
fn redact_command(line: &str, known: &[&str]) -> String {
    let mut known: Vec<&str> = known
        .iter()
        .copied()
        .filter(|value| value.len() >= MIN_KNOWN_SECRET_BYTES)
        .collect();

    known.sort_by_key(|value| std::cmp::Reverse(value.len()));

    let mut text = line.to_owned();

    for value in known {
        text = text.replace(value, REDACTED);
    }

    let mut out = String::with_capacity(text.len());
    let mut redact_next = false;
    let mut glued_password = false;
    let mut open_quote: Option<char> = None;
    let mut rest = text.as_str();

    while !rest.is_empty() {
        let word_end = word_end(rest);
        let (word, after) = rest.split_at(word_end);
        let space_end = after
            .find(|c: char| !c.is_whitespace())
            .unwrap_or(after.len());
        let (space, next) = after.split_at(space_end);

        rest = next;

        if word.is_empty() {
            out.push_str(space);
            continue;
        }

        if let Some(quote) = open_quote {
            if word.ends_with(quote) {
                open_quote = None;
            }

            out.push_str(&redacted(word));
            out.push_str(space);
            continue;
        }

        let core = unquoted(word);
        let lower = core.to_ascii_lowercase();

        if redact_next {
            if AUTH_SCHEMES.contains(&lower.as_str()) {
                out.push_str(word);
            } else {
                redact_next = false;
                open_quote = opens_quote(word);
                out.push_str(&redacted(word));
            }

            out.push_str(space);
            continue;
        }

        if COMMAND_SEPARATORS.contains(&core) || core.ends_with(';') {
            glued_password = false;
        } else if GLUED_PASSWORD_PROGRAMS.contains(&core.rsplit('/').next().unwrap_or(core)) {
            glued_password = true;
        }

        if lower == "bearer"
            || lower.ends_with("authorization:")
            || lower.strip_suffix(':').is_some_and(is_secret_header)
            || is_secret_flag(&lower)
        {
            redact_next = true;
            out.push_str(word);
        } else if glued_password && core.starts_with("-p") && core.len() > "-p".len() {
            let lead = word.len() - word.trim_start_matches(['"', '\'']).len();
            let (head, value) = word.split_at(lead + "-p".len());

            open_quote = opens_quote(value);
            out.push_str(head);
            out.push_str(&redacted(value));
        } else if let Some(split) = value_start(word, &lower) {
            let (head, value) = word.split_at(split);

            if AUTH_SCHEMES.contains(&unquoted(value).to_ascii_lowercase().as_str()) {
                redact_next = true;
                out.push_str(word);
            } else {
                open_quote = opens_quote(value);
                out.push_str(head);
                out.push_str(&redacted(value));
            }
        } else {
            out.push_str(word);
        }

        out.push_str(space);
    }

    redact_url_passwords(&out)
}

/// `text` with the password of each `scheme://user:password@host` replaced, keeping the scheme, user and host readable.
fn redact_url_passwords(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;

    while let Some(at) = rest.find("://") {
        let scheme = rest[..at]
            .rsplit(|c: char| !(c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.')))
            .next()
            .unwrap_or("");
        let (head, tail) = rest.split_at(at + "://".len());
        let word = &tail[..word_end(tail)];
        let authority = &word[..word.find(['/', '?', '#', '"', '\'']).unwrap_or(word.len())];
        let password = scheme
            .starts_with(|c: char| c.is_ascii_alphabetic())
            .then(|| authority.rfind('@'))
            .flatten()
            .and_then(|user_end| {
                let colon = authority[..user_end].find(':')?;

                (colon + 1 < user_end).then_some((colon + 1, user_end))
            });

        out.push_str(head);

        match password {
            Some((start, end)) => {
                out.push_str(&authority[..start]);
                out.push_str(REDACTED);
                out.push_str(&authority[end..]);
            }
            None => out.push_str(authority),
        }

        rest = &tail[authority.len()..];
    }

    out.push_str(rest);
    out
}

/// Where the first word of `text` ends: at whitespace, except a backslash-escaped one, which the shell keeps in the word.
fn word_end(text: &str) -> usize {
    let mut escaped = false;

    for (at, c) in text.char_indices() {
        if escaped {
            escaped = false;
        } else if c == '\\' {
            escaped = true;
        } else if c.is_whitespace() {
            return at;
        }
    }

    text.len()
}

/// Where the secret value starts inside one word: after `authorization:`, after `--token=` and the like, or after
/// `NAME=` when the name looks like a credential's.
fn value_start(word: &str, lower: &str) -> Option<usize> {
    let lead = word.len() - word.trim_start_matches(['"', '\'']).len();
    let value_at =
        |prefix_len: usize| (lead + prefix_len < word.len()).then_some(lead + prefix_len);

    if let Some(at) = lower.find("authorization:") {
        return value_at(at + "authorization:".len());
    }

    if let Some(colon) = lower.find(':') {
        if is_secret_header(&lower[..colon]) {
            return value_at(colon + 1);
        }
    }

    if let Some(eq) = lower.find('=') {
        if is_secret_flag(&lower[..eq]) {
            return value_at(eq + 1);
        }
    }

    let core = unquoted(word);
    let eq = core.find('=')?;
    let name = &core[..eq];
    let upper = name.to_ascii_uppercase();

    (!name.is_empty()
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
        && SECRET_NAME_PARTS.iter().any(|part| upper.contains(part)))
    .then_some(())
    .and_then(|()| value_at(eq + 1))
}

/// Whether a lowercased word is a flag whose value is a credential: `-u`, `--user`, or a name such as `--auth-token`.
fn is_secret_flag(lower: &str) -> bool {
    let name = lower.trim_start_matches('-');

    SECRET_FLAGS.contains(&lower) || (name.len() < lower.len() && has_secret_part(name, &["auth"]))
}

/// Whether a lowercased name is a header carrying a credential, such as `x-api-key` or `cookie`.
fn is_secret_header(name: &str) -> bool {
    has_secret_part(name, &["auth", "cookie"])
}

/// Whether `name` is made of `-`/`_`-separated words and one of them names a credential.
fn has_secret_part(name: &str, extra: &[&str]) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        && name.split(['-', '_']).any(|part| {
            SECRET_WORD_PARTS.iter().any(|secret| part.contains(secret))
                || extra
                    .iter()
                    .any(|secret| part.contains(secret) && !matches!(part, "author" | "authors"))
        })
}

fn unquoted(word: &str) -> &str {
    word.trim_matches(['"', '\''])
}

/// The quote a value opens and does not close within its word.
fn opens_quote(value: &str) -> Option<char> {
    let quote = value.chars().next().filter(|c| matches!(c, '"' | '\''))?;

    (value.matches(quote).count() % 2 == 1).then_some(quote)
}

/// `word` with everything but its surrounding quotes replaced.
fn redacted(word: &str) -> String {
    let lead = word.len() - word.trim_start_matches(['"', '\'']).len();
    let trail = word.len() - word.trim_end_matches(['"', '\'']).len();

    if lead + trail >= word.len() {
        return word.to_owned();
    }

    format!("{}{REDACTED}{}", &word[..lead], &word[word.len() - trail..])
}

#[cfg(all(test, unix))]
mod tests {
    use crate::test_dir::TestDir;
    use std::fs;
    use std::path::Path;
    use std::time::Duration;

    use super::*;
    use crate::acp::AcpUpdate;
    use crate::engine::SettingsUpdate;

    /// A device with one registered agent, a shared folder holding the agent's approved folder, and a folder next to it.
    /// The folder tree is removed when the test ends, whether it passed or not.
    fn setup(name: &str) -> (DeviceState, PathBuf, PathBuf, PathBuf, TestDir) {
        let dir = TestDir::at(&format!("acp-term-{name}"));
        let shared = dir.join("shared");
        let project = shared.join("project");
        let other = dir.join("other");

        fs::create_dir_all(&project).unwrap();
        fs::create_dir_all(&other).unwrap();

        let shared = fs::canonicalize(shared).unwrap();
        let project = fs::canonicalize(project).unwrap();
        let other = fs::canonicalize(other).unwrap();
        let state = DeviceState::new(&dir.join("data"), Box::new(|_| {}));

        state
            .acp_update(AcpUpdate::SaveAgent {
                args: Vec::new(),
                command: "/bin/agent".into(),
                key: "agent".into(),
                label: "Agent".into(),
            })
            .unwrap();

        for folder in [&project, &other] {
            state
                .acp_update(AcpUpdate::Grant {
                    agent_key: "agent".into(),
                    folder: folder.to_string_lossy().into_owned(),
                })
                .unwrap();
        }

        let roots: SettingsUpdate =
            serde_json::from_value(json!({ "roots": [shared.to_string_lossy()] })).unwrap();

        state.settings_update(roots).unwrap();

        (state, project, other, shared, dir)
    }

    fn request(folder: &Path, line: &str) -> TerminalRequest {
        TerminalRequest {
            agent_key: "agent".into(),
            cwd: None,
            env: Vec::new(),
            folder: folder.to_string_lossy().into_owned(),
            line: line.into(),
            output_byte_limit: None,
        }
    }

    fn refusal(state: &DeviceState, request: &TerminalRequest) -> String {
        match state.acp_terminal_start(request) {
            Ok(_) => panic!("the terminal started"),
            Err(error) => error,
        }
    }

    #[test]
    fn refuses_an_agent_not_approved_for_the_folder_and_a_working_folder_outside_it() {
        let (state, project, other, shared, _scratch) = setup("refusals");
        let stranger = TerminalRequest {
            agent_key: "someone-else".into(),
            ..request(&project, "echo hi")
        };

        assert!(refusal(&state, &stranger).contains("not approved"));

        let outside = TerminalRequest {
            cwd: Some(shared.to_string_lossy().into_owned()),
            ..request(&project, "echo hi")
        };

        assert!(refusal(&state, &outside).contains("inside the agent's folder"));

        // Approved, but not one of the shared folders: the sandbox would not let it write there.
        assert!(refusal(&state, &request(&other, "echo hi")).contains("shared folders"));
    }

    #[test]
    fn refuses_a_variable_the_agent_may_not_set_and_an_empty_command() {
        let (state, project, _, _, _scratch) = setup("variables");
        let reserved = TerminalRequest {
            env: vec![("NEORE_DEVICE_SECRET".into(), "x".into())],
            ..request(&project, "echo hi")
        };

        // The reason must be the refusal itself, not a sandbox or start error: a start that accepted the variable could
        // still fail later on a machine without a sandbox, and only the message tells that apart.
        assert_eq!(
            refusal(&state, &reserved),
            "NEORE_DEVICE_SECRET is reserved by Neore"
        );
        assert_eq!(
            refusal(&state, &request(&project, "   ")),
            "the command is empty or too long"
        );
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn cannot_write_in_a_sibling_under_the_same_shared_folder() {
        if !matches!(sandbox::support(), sandbox::Support::Available(_)) {
            eprintln!("skipping: no sandbox here");
            return;
        }

        let (state, project, _, shared, _scratch) = setup("sibling");
        // A folder the person shares, next to the agent's approved one, and not approved for the agent.
        let sibling = shared.join("sibling");

        fs::create_dir_all(&sibling).unwrap();
        let sibling = fs::canonicalize(sibling).unwrap();
        let line = format!("echo leaked > '{}/leak.txt'", sibling.display());
        let terminal = state
            .acp_terminal_start(&request(&project, &line))
            .unwrap_or_else(|error| panic!("the terminal did not start: {error}"));
        let exit = terminal.wait(Duration::from_secs(20)).expect("ended");

        assert_ne!(exit.exit_code, Some(0), "{}", terminal.output().output);
        assert!(!sibling.join("leak.txt").exists());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_folder_swapped_for_a_symlink_after_its_check_gives_no_write_access_to_the_target() {
        if !matches!(sandbox::support(), sandbox::Support::Available(_)) {
            eprintln!("skipping: no sandbox here");
            return;
        }

        let (_, project, other, _, _scratch) = setup("swap");
        let (_pinned, writable) = pin(&project).unwrap();
        let moved = project.with_file_name("moved");

        fs::rename(&project, &moved).unwrap();
        std::os::unix::fs::symlink(&other, &project).unwrap();

        let policy = sandbox::policy_for_call(
            &sandbox::support(),
            false,
            sandbox::NetworkTier::Off,
            std::slice::from_ref(&writable),
            None,
        )
        .unwrap()
        .unwrap();
        let line = format!(
            "echo kept > '{}/kept.txt'; echo leaked > '{}/leak.txt'",
            moved.display(),
            project.display()
        );
        let terminal =
            Terminal::start(&line, &moved, &policy, &[], 1024, Duration::from_secs(20)).unwrap();
        let exit = terminal.wait(Duration::from_secs(20)).expect("ended");

        assert_ne!(exit.exit_code, Some(0), "{}", terminal.output().output);
        assert!(moved.join("kept.txt").exists());
        assert!(!other.join("leak.txt").exists());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn refuses_to_pin_a_path_that_no_longer_names_the_checked_folder() {
        let (_, project, _, shared, _scratch) = setup("pin-link");
        let link = shared.join("link");

        std::os::unix::fs::symlink(&project, &link).unwrap();

        assert!(pin(&link).is_err());
        assert!(pin(&project).is_ok());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn cannot_read_the_environment_of_a_host_process() {
        if !matches!(sandbox::support(), sandbox::Support::Available(_)) {
            eprintln!("skipping: no sandbox here");
            return;
        }

        let (state, project, _, _, _scratch) = setup("environ");
        let (name, value) = std::env::vars()
            .next()
            .expect("the test has an environment");
        let host = std::process::id();
        // Its own environment stays readable: the refusal is Landlock's scoping of other processes, not a hidden `/proc`.
        let line = format!("cat /proc/self/environ >/dev/null && cat /proc/{host}/environ");
        let terminal = state
            .acp_terminal_start(&request(&project, &line))
            .unwrap_or_else(|error| panic!("the terminal did not start: {error}"));
        let exit = terminal.wait(Duration::from_secs(20)).expect("ended");
        let output = terminal.output().output;

        assert!(
            output.contains(&format!("/proc/{host}/environ")),
            "{output}"
        );
        assert_ne!(exit.exit_code, Some(0), "{output}");
        assert!(!output.contains(&format!("{name}={value}")), "{output}");
    }

    #[test]
    fn offers_a_terminal_exactly_where_a_start_could_succeed() {
        let (state, project, _, _, _scratch) = setup("offers");
        let available = state.acp_terminal_available(project.to_str().unwrap());
        let started = state.acp_terminal_start(&request(&project, "true"));

        assert_eq!(available, started.is_ok(), "{:?}", started.err());
    }

    #[test]
    fn offers_no_terminal_for_a_folder_no_one_shares() {
        let (state, _, other, _, _scratch) = setup("unshared");

        assert!(!state.acp_terminal_available(other.to_str().unwrap()));
    }

    #[test]
    fn redacts_credentials_from_the_audit_text() {
        assert_eq!(
            redact_command(
                "curl -H 'Authorization: Bearer abc.def' https://x.test",
                &[]
            ),
            "curl -H 'Authorization: Bearer [redacted]' https://x.test"
        );
        assert_eq!(
            redact_command("curl -H 'authorization:Bearer abc' x", &[]),
            "curl -H 'authorization:Bearer [redacted]' x"
        );
        assert_eq!(
            redact_command("tool --token s3cr3t --verbose", &[]),
            "tool --token [redacted] --verbose"
        );
        assert_eq!(
            redact_command("tool --password=\"two words\" --api-key=k", &[]),
            "tool --password=\"[redacted] [redacted]\" --api-key=[redacted]"
        );
        assert_eq!(
            redact_command("tool -u somevalue https://example.com", &[]),
            "tool -u [redacted] https://example.com"
        );
        assert_eq!(
            redact_command("git --user=alice:pw status", &[]),
            "git --user=[redacted] status"
        );
        assert_eq!(
            redact_command("GH_TOKEN=ghp_123 MY_api_key=x DEBUG=1 gh pr list", &[]),
            "GH_TOKEN=[redacted] MY_api_key=[redacted] DEBUG=1 gh pr list"
        );
        assert_eq!(
            redact_command("echo hunter22 && psql -p 5432", &["hunter22", "5"]),
            "echo [redacted] && psql -p 5432"
        );
    }

    #[test]
    fn redacts_the_value_of_a_flag_named_like_a_credential() {
        for (line, shown) in [
            (
                "tool --auth-token=tok --access-token tok --verbose",
                "tool --auth-token=[redacted] --access-token [redacted] --verbose",
            ),
            (
                "tool --client_secret='two words' --DB-PASSWD tok -v",
                "tool --client_secret='[redacted] [redacted]' --DB-PASSWD [redacted] -v",
            ),
            (
                "git log --author=alice --verbose x",
                "git log --author=alice --verbose x",
            ),
        ] {
            assert_eq!(redact_command(line, &[]), shown);
        }
    }

    #[test]
    fn redacts_the_value_of_a_header_named_like_a_credential() {
        for (line, shown) in [
            (
                "curl -H 'X-Api-Key: tok' https://x.test",
                "curl -H 'X-Api-Key: [redacted]' https://x.test",
            ),
            (
                "curl -H X-Auth-Token:tok -H \"Cookie: tok\" x",
                "curl -H X-Auth-Token:[redacted] -H \"Cookie: [redacted]\" x",
            ),
            (
                "curl -H 'Content-Type: application/json' x",
                "curl -H 'Content-Type: application/json' x",
            ),
        ] {
            assert_eq!(redact_command(line, &[]), shown);
        }
    }

    #[test]
    fn redacts_a_password_glued_to_the_p_flag_of_a_mysql_client() {
        for (line, shown) in [
            (
                "mysql -u root -ptok db",
                "mysql -u [redacted] -p[redacted] db",
            ),
            (
                "/usr/bin/mariadb -p'two words' db",
                "/usr/bin/mariadb -p'[redacted] [redacted]' db",
            ),
            (
                "mysql -p db && mkdir -pv out",
                "mysql -p db && mkdir -pv out",
            ),
            ("tar -pxf a.tar", "tar -pxf a.tar"),
        ] {
            assert_eq!(redact_command(line, &[]), shown);
        }
    }

    #[test]
    fn redacts_every_part_of_a_value_with_escaped_spaces() {
        for (line, shown) in [
            (
                "tool --password=two\\ words --verbose",
                "tool --password=[redacted] --verbose",
            ),
            ("tool -u two\\ words x", "tool -u [redacted] x"),
            ("GH_TOKEN=two\\ \\ words gh", "GH_TOKEN=[redacted] gh"),
        ] {
            let redacted = redact_command(line, &[]);

            assert_eq!(redacted, shown);
            assert!(
                !redacted.contains("two") && !redacted.contains("words"),
                "{redacted}"
            );
        }

        assert_eq!(
            redact_command("echo a\\\\ --token s3cr3t", &[]),
            "echo a\\\\ --token [redacted]"
        );
    }

    #[test]
    fn redacts_the_password_of_a_url() {
        // Built from parts so no credential-shaped literal sits in the source: these are fixtures, not secrets.
        let url = |scheme: &str, user: &str, password: &str, rest: &str| {
            format!("{scheme}://{user}:{password}@{rest}")
        };

        for (line, shown) in [
            (
                format!(
                    "git clone {}",
                    url("https", "alice", "secret", "github.com/org/repo")
                ),
                format!(
                    "git clone {}",
                    url("https", "alice", "[redacted]", "github.com/org/repo")
                ),
            ),
            (
                format!("curl -s {} -o out", url("https", "user", "pass", "host/")),
                format!(
                    "curl -s {} -o out",
                    url("https", "user", "[redacted]", "host/")
                ),
            ),
            (
                format!(
                    "curl \"{}\" && echo ok",
                    url("https", "user", "p@ss", "host/x")
                ),
                format!(
                    "curl \"{}\" && echo ok",
                    url("https", "user", "[redacted]", "host/x")
                ),
            ),
            (
                format!("git push '{}' main", url("ssh+git", "me", "pw", "host")),
                format!(
                    "git push '{}' main",
                    url("ssh+git", "me", "[redacted]", "host")
                ),
            ),
        ] {
            assert_eq!(redact_command(&line, &[]), shown);
        }
    }

    #[test]
    fn leaves_a_url_without_a_password_unchanged() {
        for line in [
            "curl https://host/x".to_owned(),
            "curl https://user@host/x".to_owned(),
            "curl https://host:8080/a@b".to_owned(),
            format!("echo {}", "://user:pw@host"),
        ] {
            assert_eq!(redact_command(&line, &[]), line);
        }
    }

    #[test]
    fn keeps_trailing_whitespace_and_refuses_a_blank_command() {
        assert_eq!(command_line("  echo a\\ "), Ok("echo a\\ "));
        assert!(command_line(" \t\n ").is_err());
        assert!(command_line(&format!("{} ", "x".repeat(MAX_LINE_BYTES))).is_ok());
    }

    #[test]
    fn leaves_an_ordinary_command_unchanged() {
        for line in [
            "cargo test -p device-core",
            "git log --oneline -5 && echo \"a  b\"",
            "TOKEN= true",
        ] {
            assert_eq!(redact_command(line, &[]), line);
        }
    }

    #[test]
    fn runs_the_command_as_given_and_audits_it_redacted() {
        if !matches!(sandbox::support(), sandbox::Support::Available(_)) {
            eprintln!("skipping: no sandbox here");
            return;
        }

        let (state, project, _, _, scratch) = setup("redacts");
        let line = "TOKEN=sentinel-one; echo \"$TOKEN Bearer sentinel-two\"; true --password=sentinel-three\\ sentinel-four";
        let terminal = state
            .acp_terminal_start(&request(&project, line))
            .unwrap_or_else(|error| panic!("the terminal did not start: {error}"));
        let exit = terminal.wait(Duration::from_secs(20)).expect("ended");
        let output = terminal.output().output;

        assert_eq!(exit.exit_code, Some(0), "{output}");
        assert!(
            output.contains("sentinel-one Bearer sentinel-two"),
            "{output}"
        );

        let audit = fs::read_to_string(scratch.join("data/device-audit.jsonl")).unwrap();

        assert!(
            audit.contains("acp_terminal") && audit.contains("[redacted]"),
            "{audit}"
        );
        assert!(!audit.contains("sentinel-"), "{audit}");
    }

    #[test]
    fn runs_an_allowed_command_in_the_sandbox_of_the_agent_folder() {
        if !matches!(sandbox::support(), sandbox::Support::Available(_)) {
            eprintln!("skipping: no sandbox here");
            return;
        }

        let (state, project, _, _, _scratch) = setup("runs");
        // Only an unavailable sandbox skips the test (above). Once it is available, any refusal to start is a regression.
        let terminal = state
            .acp_terminal_start(&request(&project, "pwd; echo made > made.txt"))
            .unwrap_or_else(|error| panic!("the terminal did not start: {error}"));
        let exit = terminal.wait(Duration::from_secs(20)).expect("ended");

        assert_eq!(exit.exit_code, Some(0), "{}", terminal.output().output);
        assert!(terminal.output().output.contains("project"));
        assert!(project.join("made.txt").exists());
    }
}
