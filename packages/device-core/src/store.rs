//! The device's persisted state: the pairing, the servers reached over SSH, the shared
//! folders, the local MCP servers, the allow rules and the shell-sandbox policy. One JSON
//! file in the app data dir, owner-only (0600 on Unix), written atomically.
//!
//! Every secret lives in the OS keychain (service `dev.neore.device`, account = device
//! id): the pairing's and one per server, which only this desktop ever holds. The file
//! keeps one only when the keychain refuses.
//!
//! Only Rust writes it, and only on the local window's commands or a confirmed
//! pairing — the remote page has no command that changes it.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use super::acp::{AcpAgent, AcpConsent, EnvVars};
use super::acp_worktree::{AcpWorktree, FolderFeatures, UpdatedFolder};
use super::mcp::McpServerConfig;
use super::sandbox::NetworkTier;

const KEYCHAIN_SERVICE: &str = "dev.neore.device";

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Pairing {
    pub account_label: String,
    pub device_id: String,
    /// Empty once the keychain holds it; present in the file only as a fallback.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub secret: String,
}

/// A server this desktop reaches over SSH and speaks for. It is a device of its own on the backend, so it has
/// its own secret; the server itself never sees it.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Host {
    /// Coding agents (ACP) registered for THIS server, in the local window: the command is a path on the server.
    /// The variables the person set globally apply to them too.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub acp_agents: Vec<AcpAgent>,
    /// The (agent, folder) pairs approved for this server. The folder is one of its shared folders.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub acp_consents: Vec<AcpConsent>,
    /// The person lets the backend hand THIS server's agents a block of account guidance with a prompt. Off unless
    /// switched on in the local window.
    #[serde(default)]
    pub acp_context: bool,
    /// The approved folders of this server, by id, whose project the person trusts to tell coding agents what to run by itself
    /// (`project_settings.rs`). The server looks for such settings; the answer is kept here.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub acp_trusted_projects: BTreeSet<String>,
    pub address: String,
    /// The server's other addresses, tried before `address` (`ssh_route.rs`). Set only in the local window.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub alternates: Vec<String>,
    /// "Allow network for shell commands" turned ON for this server.
    #[serde(default)]
    pub allow_shell_network: bool,
    /// "Require sandbox for shell commands" turned OFF for this server, stored inverted like the desktop's.
    #[serde(default)]
    pub allow_unsandboxed_shell: bool,
    pub device_id: String,
    #[serde(default)]
    pub forward_agent: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identity_file: Option<String>,
    pub name: String,
    pub port: u16,
    /// Absolute folders ON THE SERVER; the server checks them against its own filesystem.
    #[serde(default)]
    pub roots: Vec<String>,
    /// Empty once the keychain holds it; present in the file only as a fallback.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub secret: String,
    pub user: String,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    /// Coding agents (ACP) the user registered in the local window.
    #[serde(default)]
    pub acp_agents: Vec<AcpAgent>,
    /// The (agent, folder) pairs the user approved in the local window. An agent starts in nothing else.
    #[serde(default)]
    pub acp_consents: Vec<AcpConsent>,
    /// The person lets the backend hand this computer's agents a block of account guidance with a prompt. Off unless
    /// switched on in the local window; a signed call cannot change it.
    #[serde(default)]
    pub acp_context: bool,
    /// Environment variables every agent gets, on top of the built environment. Values are secrets.
    #[serde(default)]
    pub acp_env: EnvVars,
    /// The person lets their other devices check, start and cancel a coding agent's sign-in here (`acp_auth_*`). Off unless switched on in
    /// the local window; a signed call cannot change it, and a pairing or an unpair switches it off.
    #[serde(default)]
    pub acp_remote_sign_in: bool,
    /// The person lets Neore's own agent on this computer take a message while a turn runs, applied at its next safe point (the `s11` arm,
    /// `agent/acp/steer.rs`): a start of it then names that arm. Off unless switched on in the local window; a signed call cannot change it,
    /// and a pairing or an unpair switches it off.
    #[serde(default)]
    pub agent_steering: bool,
    /// The person lets the coding agents on this computer use their ssh agent, so `git` over ssh and signed commits work in a chat: an agent's
    /// environment gets `SSH_AUTH_SOCK` (`login_path::agent_socket`). It lets every command an agent runs log in with every key loaded there,
    /// so it is off unless switched on in the local window; a signed call cannot change it, and a pairing or an unpair switches it off. For a
    /// server it is `forward_agent`.
    #[serde(default)]
    pub acp_ssh_agent: bool,
    /// The git worktrees the desktop made for threads of the approved folders, by this computer's registry
    /// (`acp_worktree.rs`). Only the main process writes it.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub acp_worktrees: Vec<AcpWorktree>,
    /// The folders with worktrees that an agent's update took the approval of. It approves nothing: it only keeps those worktrees
    /// registered until that agent is approved for the folder again (`acp_worktree.rs`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub acp_updated_folders: Vec<UpdatedFolder>,
    /// What the person switched on for each approved folder, by folder id. Off unless set in the local window; a
    /// signed call cannot change it, and a pairing or an unpair switches every folder off.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub folder_features: BTreeMap<String, FolderFeatures>,
    /// Tool names the user chose "Always allow" for. Cleared on every (re)pairing.
    #[serde(default)]
    pub allow_rules: Vec<String>,
    /// The user turned OFF "Require sandbox for shell commands": `shell_run`
    /// may run unconfined where the OS sandbox is unavailable. Stored inverted
    /// so a missing field (and `Settings::default()`) means "required".
    #[serde(default)]
    pub allow_unsandboxed_shell: bool,
    /// Read-only legacy form of `shell_network`: "Allow network for shell commands" turned ON. A file written
    /// before the tiers existed has this and not `shell_network`; saving writes both, so an older build still
    /// reads the restriction it knows (the middle tier is `false` there).
    #[serde(default)]
    pub allow_shell_network: bool,
    /// How far shell commands may reach into the network. Absent (a file from before the tiers) is read from
    /// `allow_shell_network`; use [`Settings::shell_network_tier`], not the field.
    #[serde(default)]
    pub shell_network: Option<NetworkTier>,
    /// The servers this desktop speaks for (`transport: ssh` on the backend).
    #[serde(default)]
    pub hosts: Vec<Host>,
    /// The person lets the Neore app ask this computer to read the MCP server lists other coding agents keep in their
    /// config files, for a review in the local window. Off unless switched on there, and off again by a pairing or an
    /// unpair; a signed call cannot change it.
    #[serde(default)]
    pub mcp_import: bool,
    /// `sudo` in a command of a coding agent on this computer asks for the person's password in the local window. Off
    /// unless switched on there, and off again by a pairing or an unpair; a signed call cannot change it.
    #[serde(default)]
    pub sudo_prompts: bool,
    /// That password may be saved on this Mac and released with a finger (`engine/sudo_touch_id.rs`). Off unless switched on in the
    /// local window, off with `sudo_prompts`, and off again by a pairing or an unpair; a signed call cannot change it.
    #[serde(default)]
    pub sudo_touch_id: bool,
    /// The person lets agents use the browser panel of this app, each action after a prompt. Off unless switched on in the local
    /// window, and off again by a pairing or an unpair; a signed call cannot change it.
    #[serde(default)]
    pub browser_tools: bool,
    /// The same for the iOS simulators and Android emulators of this computer.
    #[serde(default)]
    pub simulator_tools: bool,
    #[serde(default)]
    pub mcp_servers: Vec<McpServerConfig>,
    #[serde(default)]
    pub pairing: Option<Pairing>,
    /// Folders the file and shell tools may reach.
    #[serde(default)]
    pub roots: Vec<String>,
}

impl Settings {
    /// The network tier of `shell_run`: the stored one, else what the legacy switch said.
    pub fn shell_network_tier(&self) -> NetworkTier {
        self.shell_network.unwrap_or(if self.allow_shell_network {
            NetworkTier::On
        } else {
            NetworkTier::Off
        })
    }

    /// Sets the tier, keeping the legacy switch in step (`On` is the only tier it can say).
    pub fn set_shell_network(&mut self, tier: NetworkTier) {
        self.shell_network = Some(tier);
        self.allow_shell_network = tier == NetworkTier::On;
    }
}

/// How long a state file that could not be read is given before the next try. A backup, a virus scanner or a waking disk holds one for a moment.
const READ_PAUSES: &[Duration] = if cfg!(test) {
    &[Duration::ZERO; 2]
} else {
    &[
        Duration::from_millis(50),
        Duration::from_millis(150),
        Duration::from_millis(400),
    ]
};

/// The bytes of a state file, or `None` when there is none. An error says nothing about what the file holds: it is not a damaged
/// file, and must not be answered by writing a new one.
fn read_state(path: &Path) -> io::Result<Option<Vec<u8>>> {
    read_trying(|| fs::read(path))
}

fn read_trying(mut read: impl FnMut() -> io::Result<Vec<u8>>) -> io::Result<Option<Vec<u8>>> {
    let mut pauses = READ_PAUSES.iter();

    loop {
        match read() {
            Ok(bytes) => return Ok(Some(bytes)),
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => match pauses.next() {
                Some(pause) => std::thread::sleep(*pause),
                None => return Err(error),
            },
        }
    }
}

/// Reads the settings file. A missing file is the first run and gives the defaults. A file that cannot be parsed is moved aside
/// (not overwritten) before the defaults are used: the next save would otherwise replace the only copy of the pairing,
/// the folders and the rules. A file that cannot be read is an error, and stays where it is.
fn read_file(path: &Path) -> Result<Option<Settings>, String> {
    let Some(bytes) = read_state(path).map_err(|error| error.to_string())? else {
        return Ok(None);
    };

    // Line and column only: serde's message can quote a stored value, and the file holds secrets.
    match serde_json::from_slice(&bytes) {
        Ok(settings) => Ok(Some(settings)),
        Err(error) => {
            move_aside(
                path,
                &format!(
                    "parse error at line {} column {}",
                    error.line(),
                    error.column()
                ),
            );

            Ok(None)
        }
    }
}

fn move_aside(path: &Path, reason: &str) {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|age| age.as_nanos())
        .unwrap_or_default();
    let aside = path.with_extension(format!("json.corrupt-{stamp}"));

    eprintln!(
        "[device-core] device.json could not be read ({reason}); moved to {}",
        aside.display()
    );
    let _ = fs::rename(path, aside);
}

fn keychain_set(device_id: &str, secret: &str) -> Result<(), String> {
    keyring::Entry::new(KEYCHAIN_SERVICE, device_id)
        .and_then(|entry| entry.set_password(secret))
        .map_err(|error| error.to_string())
}

fn keychain_get(device_id: &str) -> Result<String, String> {
    keyring::Entry::new(KEYCHAIN_SERVICE, device_id)
        .and_then(|entry| entry.get_password())
        .map_err(|error| error.to_string())
}

fn keychain_delete(device_id: &str) {
    if let Ok(entry) = keyring::Entry::new(KEYCHAIN_SERVICE, device_id) {
        let _ = entry.delete_credential();
    }
}

/// Every secret a settings value holds, by the device id it belongs to: the pairing's and each server's.
fn secrets_mut(settings: &mut Settings) -> Vec<(&str, &mut String)> {
    let paired = settings
        .pairing
        .iter_mut()
        .map(|pairing| (pairing.device_id.as_str(), &mut pairing.secret));
    let hosts = settings
        .hosts
        .iter_mut()
        .map(|host| (host.device_id.as_str(), &mut host.secret));

    paired.chain(hosts).collect()
}

/// The device ids whose secrets a settings value keeps in the keychain.
fn device_ids(settings: &Settings) -> Vec<&str> {
    settings
        .pairing
        .iter()
        .map(|pairing| pairing.device_id.as_str())
        .chain(settings.hosts.iter().map(|host| host.device_id.as_str()))
        .collect()
}

/// Reads the settings, moving a secret found in the file into the keychain. A
/// keychain that cannot be read keeps the pairing with an empty secret (calls
/// fail closed) and retries on the next load, rather than unpairing. An error means that the file is there and could not be
/// read: whoever goes on without it must not save over it.
pub fn open(path: &Path) -> Result<Settings, String> {
    remove_temporaries(path);

    let mut settings = read_file(path)?.unwrap_or_default();
    let mut inline = false;

    for (device_id, secret) in secrets_mut(&mut settings) {
        if secret.is_empty() {
            match keychain_get(device_id) {
                Ok(stored) => *secret = stored,
                Err(error) => eprintln!("[device-core] pairing secret unavailable: {error}"),
            }
        } else {
            inline = true;
        }
    }

    if inline {
        // A file from before the keychain: `save` moves the secrets and strips them.
        let _ = save(path, &settings);
    }

    Ok(settings)
}

#[cfg(test)]
pub fn load(path: &Path) -> Settings {
    open(path).unwrap()
}

pub fn save(path: &Path, settings: &Settings) -> Result<(), String> {
    let previous = read_file(path)?.unwrap_or_default();

    save_over(path, &previous, settings, |_| {})
}

/// Writes the settings over the ones they replace. The engine passes the settings it holds in memory, so a save
/// does not reread the file. `lost` is told, from another thread, of a save that was let through and then did not reach the file
/// ([`Wait::Behind`]); by then the secrets it had changed are back as they were.
pub fn save_over(
    path: &Path,
    previous: &Settings,
    settings: &Settings,
    lost: impl FnOnce(String) + Send + 'static,
) -> Result<(), String> {
    save_over_with(path, previous, settings, lost, REAL_FILES).map(|_| ())
}

/// [`save_over`] on the given file operations. The thread that finishes a held save, if there is one, is returned.
fn save_over_with(
    path: &Path,
    previous: &Settings,
    settings: &Settings,
    lost: impl FnOnce(String) + Send + 'static,
    files: Files,
) -> Result<Option<std::thread::JoinHandle<()>>, String> {
    let before = device_ids(previous);
    let after = device_ids(settings);
    // A replaced or removed pairing, or a removed server, takes its keychain entry with it, but only once the new
    // settings are on disk: while a held save waits, the file still names the old device, and a save that is never
    // replaced must leave its secret where it was.
    let removed: Vec<String> = before
        .iter()
        .filter(|id| !after.contains(*id))
        .map(|id| (*id).to_owned())
        .collect();
    // Re-pairing the same device overwrites its keychain entry; the old one is kept to put back on failure.
    let overwritten: Arc<Mutex<Vec<(String, String)>>> = Arc::default();
    let put_back = {
        let overwritten = Arc::clone(&overwritten);

        move || restore_secrets(&overwritten)
    };
    let on_lost = put_back.clone();
    let wait = Wait::Behind {
        landed: Box::new(move || {
            for device_id in &removed {
                keychain_delete(device_id);
            }
        }),
        lost: Box::new(move |error| {
            on_lost();
            lost(error);
        }),
    };
    // Under the lock of the file's saves, so no other save's keychain writes or put-backs come between this one's.
    let text = || {
        let mut stored = settings.clone();

        *overwritten.lock().unwrap() = stored
            .pairing
            .iter()
            .map(|pairing| pairing.device_id.as_str())
            .chain(stored.hosts.iter().map(|host| host.device_id.as_str()))
            .filter(|device_id| before.contains(device_id))
            .filter_map(|device_id| {
                keychain_get(device_id)
                    .ok()
                    .map(|secret| (device_id.to_owned(), secret))
            })
            .collect();

        for (device_id, secret) in secrets_mut(&mut stored) {
            if !secret.is_empty() {
                match keychain_set(device_id, secret) {
                    Ok(()) => secret.clear(),
                    Err(error) => eprintln!(
                        "[device-core] keychain unavailable, secret kept in device.json: {error}"
                    ),
                }
            }
        }

        serde_json::to_string_pretty(&stored).map_err(|error| error.to_string())
    };

    write_owner_only(path, text, put_back, wait, files)
}

/// The temporary files of saves that never ended (the app stopped while one was held). Nothing is saving yet when the settings are opened.
fn remove_temporaries(path: &Path) {
    let (Some(parent), Some(name)) = (
        path.parent(),
        path.file_name().and_then(|name| name.to_str()),
    ) else {
        return;
    };
    let Ok(entries) = fs::read_dir(parent) else {
        return;
    };

    for entry in entries.flatten() {
        let found = entry.file_name();
        let found = found.to_string_lossy();

        if found != name && found.starts_with(name) && found.ends_with(".tmp") {
            let _ = fs::remove_file(entry.path());
        }
    }
}

fn restore_secrets(overwritten: &Mutex<Vec<(String, String)>>) {
    for (device_id, secret) in overwritten.lock().unwrap().iter() {
        let _ = keychain_set(device_id, secret);
    }
}

/// The envelope nonces seen so far, as `nonce → expiresAt`. A damaged file reads as none; one that cannot be read is an error.
pub fn load_nonces(path: &Path) -> io::Result<HashMap<String, u64>> {
    Ok(read_state(path)?
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default())
}

/// Like [`load_nonces`], but a file that exists and cannot be read or parsed is an error rather than an empty
/// history: an empty one would let a call that was already accepted be accepted again. A missing file is a new start.
pub fn load_nonces_strict(path: &Path) -> Result<HashMap<String, u64>, String> {
    match fs::read_to_string(path) {
        Ok(text) => {
            serde_json::from_str(&text).map_err(|_| format!("{} is damaged", path.display()))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(HashMap::new()),
        Err(error) => Err(format!("{} could not be read: {error}", path.display())),
    }
}

pub fn save_nonces(path: &Path, nonces: &HashMap<String, u64>) -> Result<(), String> {
    let text = serde_json::to_string(nonces).map_err(|error| error.to_string())?;

    write_owner_only(path, || Ok(text), || {}, Wait::Here, REAL_FILES).map(|_| ())
}

/// Puts the folder entry of `path` on disk, so a rename that replaced it survives a power loss. Unix only: elsewhere a
/// folder cannot be opened to sync.
pub fn sync_folder_of(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    if let Some(parent) = path.parent() {
        fs::File::open(parent)
            .and_then(|dir| dir.sync_all())
            .map_err(|error| error.to_string())?;
    }

    Ok(())
}

/// What a save does while another program holds the file it replaces.
enum Wait {
    /// It waits on this thread, and is on disk when it returns.
    Here,
    /// It returns, and the file is replaced from another thread: the settings are saved on the app's main thread, which must not stand still.
    /// `landed` runs once the new file is in place (at once, when nothing held it) and `lost` when it never was, with why. A save that a
    /// newer one overtook runs neither: the newer one is the one that counts.
    Behind {
        landed: Box<dyn FnOnce() + Send>,
        lost: Box<dyn FnOnce(String) + Send>,
    },
}

/// The file operations a save makes, so a held file can be tested on every system.
#[derive(Clone, Copy)]
struct Files {
    rename: fn(&Path, &Path) -> io::Result<()>,
    held: fn(&io::Error) -> bool,
    pause: Duration,
}

const REAL_FILES: Files = Files {
    rename: |from, to| {
        fs::rename(from, to).map_err(|error| {
            // Windows says "access denied" of a folder in the file's place too. Nobody holds that, and waiting for it is in vain.
            if to.is_dir() {
                io::Error::from(io::ErrorKind::IsADirectory)
            } else {
                error
            }
        })
    },
    held: is_held,
    pause: RENAME_PAUSE,
};

const RENAME_PAUSE: Duration = Duration::from_millis(50);
/// Two seconds of them.
const RENAME_TRIES: u32 = 40;

/// The number of the latest save of each file. Held for a whole save, and by a waiting one for each try: a save that was
/// overtaken gives up, so an older state never lands over a newer one.
static SAVES: LazyLock<Mutex<HashMap<PathBuf, Arc<Mutex<u64>>>>> = LazyLock::new(Mutex::default);

/// The lock and counter of one file's saves. Each file has its own, so the keychain work of `device.json` never holds up the saves of another file.
fn saves_of(path: &Path) -> Arc<Mutex<u64>> {
    Arc::clone(SAVES.lock().unwrap().entry(path.to_owned()).or_default())
}

/// Whether another program holds the file (a virus scanner, a backup): Windows refuses to replace one that is open, and says "access denied", "sharing
/// violation" or "lock violation". Elsewhere an open file is replaced, and these numbers mean other things.
fn is_held(error: &io::Error) -> bool {
    cfg!(windows) && matches!(error.raw_os_error(), Some(5 | 32 | 33))
}

/// Tries `rename` until it works, fails for another reason than a held file, or its time is up. `Ok(false)`: a newer save took its place.
fn rename_trying(
    mut rename: impl FnMut() -> Option<io::Result<()>>,
    held: impl Fn(&io::Error) -> bool,
    pause: Duration,
) -> io::Result<bool> {
    let mut tries = 0;

    loop {
        match rename() {
            None => return Ok(false),
            Some(Ok(())) => return Ok(true),
            Some(Err(error)) if held(&error) && tries < RENAME_TRIES => tries += 1,
            Some(Err(error)) => return Err(error),
        }

        std::thread::sleep(pause);
    }
}

/// The number of the temporary file of the next save: each save has its own, so one that fails cannot touch the file a waiting one will rename.
static TEMPORARIES: AtomicU64 = AtomicU64::new(0);

/// Writes `text()` beside `path` and puts it in its place. The lock of the file's saves is held from before `text` runs until the first try
/// to replace the file is over; `undo` runs under it when the save fails then. A save counts for a waiting one only once its own file is in place or
/// waits to be: one that failed leaves the waiting save to go on.
fn write_owner_only(
    path: &Path,
    text: impl FnOnce() -> Result<String, String>,
    undo: impl FnOnce(),
    wait: Wait,
    files: Files,
) -> Result<Option<std::thread::JoinHandle<()>>, String> {
    let (landed, lost) = match wait {
        Wait::Here => (None, None),
        Wait::Behind { landed, lost } => (Some(landed), Some(lost)),
    };
    let lock = saves_of(path);
    let mut saves = lock.lock().unwrap();
    let temporary = path.with_extension(format!(
        "json.{}.tmp",
        TEMPORARIES.fetch_add(1, Ordering::Relaxed)
    ));
    let written = text().and_then(|text| write_temporary(path, &temporary, &text));

    if let Err(error) = written {
        undo();
        let _ = fs::remove_file(&temporary);

        return Err(error);
    }

    match (files.rename)(&temporary, path) {
        Err(error) if (files.held)(&error) => {}
        Err(error) => {
            undo();
            let _ = fs::remove_file(&temporary);

            return Err(error.to_string());
        }
        Ok(()) => {
            *saves += 1;

            if let Some(landed) = landed {
                landed();
            }

            return Ok(None);
        }
    }

    *saves += 1;

    let number = *saves;

    drop(saves);

    let path = path.to_owned();
    let mut finish = {
        let (lock, path, temporary) = (Arc::clone(&lock), path.clone(), temporary.clone());
        let mut landed = landed;

        move || {
            rename_trying(
                || {
                    let saves = lock.lock().unwrap();

                    if *saves != number {
                        return None;
                    }

                    let renamed = (files.rename)(&temporary, &path);

                    // In the same hold of the lock as the rename: no newer save comes between the file landing and the keychain following it.
                    if renamed.is_ok() {
                        if let Some(landed) = landed.take() {
                            landed();
                        }
                    }

                    Some(renamed)
                },
                files.held,
                files.pause,
            )
        }
    };

    match lost {
        None => finish()
            .map(|_| None)
            .map_err(|error| error.to_string())
            .inspect_err(|_| {
                let _ = fs::remove_file(&temporary);
            }),
        Some(lost) => Ok(Some(std::thread::spawn(move || {
            let outcome = finish();

            if matches!(outcome, Ok(true)) {
                return;
            }

            let _ = fs::remove_file(&temporary);

            if let Err(error) = outcome {
                eprintln!("[device-core] a settings file could not be replaced: {error}");

                // Only while no newer save has come, and the lock is kept while `lost` puts the secrets back: the keychain then belongs to the newer one.
                let saves = lock.lock().unwrap();

                if *saves == number {
                    lost(error.to_string());
                }
            }
        }))),
    }
}

fn write_temporary(path: &Path, temporary: &Path, text: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }

    let mut options = fs::OpenOptions::new();

    options.write(true).create(true).truncate(true);

    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;

        options.mode(0o600);
    }

    let mut file = options.open(temporary).map_err(|error| error.to_string())?;

    // The mode above applies only when the file is created: a leftover temporary file keeps its own.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;

        file.set_permissions(fs::Permissions::from_mode(0o600))
            .map_err(|error| error.to_string())?;
    }

    file.write_all(text.as_bytes())
        .and_then(|()| file.sync_all())
        .map_err(|error| error.to_string())
}

/// An in-process keychain for tests, so they never touch the real one. A device id
/// that starts with `unavailable` is refused on write, like a locked keychain. Public so the integration tests
/// that drive a whole `DeviceState` can use it, behind `test-support`, which no shipped build enables.
#[cfg(any(test, feature = "test-support"))]
#[doc(hidden)]
pub mod test_keychain {
    use std::collections::BTreeMap;
    use std::sync::{Mutex, Once};

    use keyring::credential::{Credential, CredentialApi, CredentialBuilderApi};

    use super::KEYCHAIN_SERVICE;

    static SECRETS: Mutex<BTreeMap<(String, String), Vec<u8>>> = Mutex::new(BTreeMap::new());
    static INSTALL: Once = Once::new();

    pub fn install() {
        INSTALL.call_once(|| keyring::set_default_credential_builder(Box::new(Builder)));
    }

    pub fn holds(device_id: &str) -> bool {
        SECRETS
            .lock()
            .unwrap()
            .contains_key(&(KEYCHAIN_SERVICE.to_owned(), device_id.to_owned()))
    }

    struct Builder;

    impl CredentialBuilderApi for Builder {
        fn build(
            &self,
            _target: Option<&str>,
            service: &str,
            user: &str,
        ) -> keyring::Result<Box<Credential>> {
            Ok(Box::new(Item {
                key: (service.to_owned(), user.to_owned()),
            }))
        }

        fn as_any(&self) -> &dyn std::any::Any {
            self
        }
    }

    struct Item {
        key: (String, String),
    }

    impl CredentialApi for Item {
        fn set_secret(&self, secret: &[u8]) -> keyring::Result<()> {
            if self.key.1.starts_with("unavailable") {
                return Err(keyring::Error::NoStorageAccess("locked".into()));
            }

            SECRETS
                .lock()
                .unwrap()
                .insert(self.key.clone(), secret.to_vec());
            Ok(())
        }

        fn get_secret(&self) -> keyring::Result<Vec<u8>> {
            SECRETS
                .lock()
                .unwrap()
                .get(&self.key)
                .cloned()
                .ok_or(keyring::Error::NoEntry)
        }

        fn delete_credential(&self) -> keyring::Result<()> {
            SECRETS
                .lock()
                .unwrap()
                .remove(&self.key)
                .map(|_| ())
                .ok_or(keyring::Error::NoEntry)
        }

        fn as_any(&self) -> &dyn std::any::Any {
            self
        }
    }
}

#[cfg(test)]
mod tests {
    use super::test_keychain::{self, holds};
    use super::*;
    use crate::test_dir::TestDir;

    fn pairing(device_id: &str, secret: &str) -> Settings {
        Settings {
            pairing: Some(Pairing {
                account_label: "me".into(),
                device_id: device_id.into(),
                secret: secret.into(),
            }),
            ..Settings::default()
        }
    }

    fn temp_file(name: &str) -> (TestDir, std::path::PathBuf) {
        let dir = TestDir::at(&format!("device-{name}"));
        let path = dir.join("device.json");

        (dir, path)
    }

    #[test]
    fn the_secret_lives_in_the_keychain_not_the_file() {
        test_keychain::install();
        let (_dir, path) = temp_file("keychain");

        save(&path, &pairing("kc-1", "secret-kc")).unwrap();

        assert!(holds("kc-1"));
        assert!(!fs::read_to_string(&path).unwrap().contains("secret-kc"));
        assert_eq!(load(&path), pairing("kc-1", "secret-kc"));
    }

    #[test]
    fn a_file_from_before_the_context_switch_keeps_its_pairing_and_server_with_the_switch_off() {
        test_keychain::install();
        let (_dir, path) = temp_file("legacy-context");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        // Written by a build that had no `acpContext`, at either level.
        fs::write(
            &path,
            r#"{"pairing":{"accountLabel":"me","deviceId":"lc-desktop","secret":"lc-secret"},"hosts":[{"address":"example.test","deviceId":"lc-host","name":"box","port":22,"user":"me","secret":"lc-host-secret"}],"roots":[]}"#,
        )
        .unwrap();

        let loaded = load(&path);

        assert_eq!(loaded.pairing.as_ref().unwrap().device_id, "lc-desktop");
        assert_eq!(loaded.hosts.len(), 1);
        assert_eq!(loaded.hosts[0].device_id, "lc-host");
        // Their secrets came through too (moved to the keychain and read back): an upgrade must not leave either unpaired.
        assert_eq!(loaded.pairing.as_ref().unwrap().secret, "lc-secret");
        assert_eq!(loaded.hosts[0].secret, "lc-host-secret");
        assert!(!loaded.acp_context);
        assert!(!loaded.hosts[0].acp_context);
    }

    #[test]
    fn migrates_an_inline_secret_into_the_keychain() {
        test_keychain::install();
        let (_dir, path) = temp_file("migrate");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(
            &path,
            r#"{"pairing":{"accountLabel":"me","deviceId":"mig-1","secret":"inline-secret"},"roots":[]}"#,
        )
        .unwrap();

        assert_eq!(load(&path), pairing("mig-1", "inline-secret"));
        assert!(holds("mig-1"));
        assert!(!fs::read_to_string(&path).unwrap().contains("inline-secret"));
    }

    #[test]
    fn keeps_the_secret_in_the_file_when_the_keychain_refuses() {
        test_keychain::install();
        let (_dir, path) = temp_file("fallback");

        save(&path, &pairing("unavailable-1", "fallback-secret")).unwrap();

        assert!(!holds("unavailable-1"));
        assert_eq!(load(&path), pairing("unavailable-1", "fallback-secret"));
    }

    #[test]
    fn a_replaced_pairing_drops_its_keychain_entry() {
        test_keychain::install();
        let (_dir, path) = temp_file("replace");

        save(&path, &pairing("old-1", "old-secret")).unwrap();
        save(&path, &pairing("new-1", "new-secret")).unwrap();

        assert!(!holds("old-1"));
        assert!(holds("new-1"));
    }

    #[test]
    fn a_failed_save_keeps_the_previous_secret() {
        test_keychain::install();
        let (_dir, path) = temp_file("rollback");

        save(&path, &pairing("rb-1", "old-secret")).unwrap();
        let loaded = load(&path);

        assert!(save_over_with(
            &path,
            &loaded,
            &pairing("rb-1", "new-secret"),
            |_| {},
            files(storage_full)
        )
        .is_err());
        assert_eq!(keychain_get("rb-1").unwrap(), "old-secret");
        assert_eq!(load(&path), pairing("rb-1", "old-secret"));
    }

    fn host(device_id: &str, secret: &str) -> Host {
        Host {
            acp_agents: Vec::new(),
            acp_consents: Vec::new(),
            acp_context: false,
            acp_trusted_projects: Default::default(),
            address: "build.example.com".into(),
            alternates: Vec::new(),
            allow_shell_network: false,
            allow_unsandboxed_shell: false,
            device_id: device_id.into(),
            forward_agent: false,
            identity_file: None,
            name: "build-box".into(),
            port: 22,
            roots: vec!["/srv/app".into()],
            secret: secret.into(),
            user: "deploy".into(),
        }
    }

    fn with_hosts(device_id: &str, secret: &str, hosts: Vec<Host>) -> Settings {
        Settings {
            hosts,
            ..pairing(device_id, secret)
        }
    }

    #[test]
    fn each_server_keeps_its_own_secret_in_the_keychain() {
        test_keychain::install();
        let (_dir, path) = temp_file("hosts");
        let settings = with_hosts(
            "hk-desktop",
            "desktop-secret",
            vec![host("hk-a", "secret-a"), host("hk-b", "secret-b")],
        );

        save(&path, &settings).unwrap();

        let text = fs::read_to_string(&path).unwrap();

        assert!(holds("hk-desktop") && holds("hk-a") && holds("hk-b"));
        assert!(!text.contains("secret-a") && !text.contains("secret-b"));
        assert_eq!(keychain_get("hk-a").unwrap(), "secret-a");
        assert_eq!(keychain_get("hk-b").unwrap(), "secret-b");
        assert_eq!(load(&path), settings);
    }

    #[test]
    fn a_removed_server_drops_its_keychain_entry_and_the_rest_stay() {
        test_keychain::install();
        let (_dir, path) = temp_file("host-removed");

        save(
            &path,
            &with_hosts(
                "hr-desktop",
                "desktop-secret",
                vec![host("hr-a", "secret-a"), host("hr-b", "secret-b")],
            ),
        )
        .unwrap();
        // The in-memory settings come back without secrets; the keychain still has them.
        let loaded = load(&path);
        let without_a = Settings {
            hosts: loaded
                .hosts
                .iter()
                .filter(|h| h.device_id != "hr-a")
                .cloned()
                .collect(),
            ..loaded.clone()
        };

        save_over(&path, &loaded, &without_a, |_| {}).unwrap();

        assert!(!holds("hr-a"));
        assert!(holds("hr-b") && holds("hr-desktop"));
        assert_eq!(load(&path), without_a);
    }

    #[test]
    fn dropping_the_pairing_drops_the_servers_it_held() {
        test_keychain::install();
        let (_dir, path) = temp_file("host-unpair");
        let paired = with_hosts(
            "hu-desktop",
            "desktop-secret",
            vec![host("hu-a", "secret-a")],
        );

        save(&path, &paired).unwrap();
        save_over(&path, &paired, &Settings::default(), |_| {}).unwrap();

        assert!(!holds("hu-desktop") && !holds("hu-a"));
    }

    /// A file held for `HELD_FOR` tries: the first rename and the next ones are refused, then it is let go.
    static HELD_FOR: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

    fn busy_then_free(from: &Path, to: &Path) -> io::Result<()> {
        use std::sync::atomic::Ordering;

        if HELD_FOR.load(Ordering::SeqCst) > 0 {
            HELD_FOR.fetch_sub(1, Ordering::SeqCst);

            return Err(io::Error::from(io::ErrorKind::ResourceBusy));
        }

        // The secret of the removed server is read at the moment the file lands: it must still be there.
        SECRET_AT_LANDING.store(
            test_keychain::holds("hl-a"),
            std::sync::atomic::Ordering::SeqCst,
        );

        fs::rename(from, to)
    }

    static SECRET_AT_LANDING: std::sync::atomic::AtomicBool =
        std::sync::atomic::AtomicBool::new(false);

    fn storage_full(_: &Path, _: &Path) -> io::Result<()> {
        Err(io::Error::from(io::ErrorKind::StorageFull))
    }

    fn always_busy(_: &Path, _: &Path) -> io::Result<()> {
        Err(io::Error::from(io::ErrorKind::ResourceBusy))
    }

    fn files(rename: fn(&Path, &Path) -> io::Result<()>) -> Files {
        Files {
            rename,
            held: |error| error.kind() == io::ErrorKind::ResourceBusy,
            pause: Duration::ZERO,
        }
    }

    #[test]
    fn a_removed_device_keeps_its_secret_until_the_held_file_is_replaced() {
        test_keychain::install();
        let (_dir, path) = temp_file("held-then-landed");
        let paired = with_hosts("hl-desktop", "d", vec![host("hl-a", "secret-a")]);

        save(&path, &paired).unwrap();

        let loaded = load(&path);
        // The only entry that matters here is the one of the removed server: `hl-desktop` stays.
        let without_a = Settings {
            hosts: Vec::new(),
            ..loaded.clone()
        };

        // The rename is held for the first try on the saving thread and again on the waiting one.
        HELD_FOR.store(2, std::sync::atomic::Ordering::SeqCst);

        let waiting = save_over_with(&path, &loaded, &without_a, |_| {}, files(busy_then_free))
            .unwrap()
            .expect("a held save finishes on another thread");

        waiting.join().unwrap();

        assert!(SECRET_AT_LANDING.load(std::sync::atomic::Ordering::SeqCst));
        assert_eq!(load(&path), without_a);
        assert!(!holds("hl-a"));
        assert!(holds("hl-desktop"));
    }

    #[test]
    fn a_save_that_is_never_replaced_keeps_the_secrets_it_would_have_removed_or_changed() {
        test_keychain::install();
        let (_dir, path) = temp_file("held-then-lost");
        let before = with_hosts(
            "hx-desktop",
            "d",
            vec![host("hx-a", "old-a"), host("hx-b", "old-b")],
        );

        save(&path, &before).unwrap();

        let loaded = load(&path);
        // `hx-a` is removed, `hx-b` is paired again with a new secret.
        let after = Settings {
            hosts: vec![host("hx-b", "new-b")],
            ..loaded.clone()
        };
        let (told, hear) = std::sync::mpsc::channel();
        let waiting = save_over_with(
            &path,
            &loaded,
            &after,
            move |error| told.send(error).unwrap(),
            files(always_busy),
        )
        .unwrap()
        .expect("a held save finishes on another thread");

        waiting.join().unwrap();

        assert!(!hear.recv().unwrap().is_empty());
        // The file still names both servers, so both keep their secret: the old one for `hx-b`, too.
        assert_eq!(load(&path), loaded);
        assert_eq!(keychain_get("hx-a").unwrap(), "old-a");
        assert_eq!(keychain_get("hx-b").unwrap(), "old-b");
    }

    /// The keychain can wait for the person to answer ("allow access"): while the settings wait for it, the nonces of signed calls must still be saved.
    #[test]
    fn a_save_that_waits_for_the_keychain_does_not_hold_up_the_saves_of_another_file() {
        let (_dir, path) = temp_file("keychain-wait");
        let nonces = path.with_file_name("device-nonces.json");
        let (waiting, is_waiting) = std::sync::mpsc::channel();
        let (answer, answered) = std::sync::mpsc::channel::<()>();
        let settings = path.clone();
        let blocked = std::thread::spawn(move || {
            write_owner_only(
                &settings,
                || {
                    waiting.send(()).unwrap();
                    answered.recv().unwrap();

                    Ok("{}".to_owned())
                },
                || {},
                Wait::Here,
                REAL_FILES,
            )
        });

        is_waiting.recv().unwrap();

        let (saved, hear) = std::sync::mpsc::channel();
        let other = std::thread::spawn(move || {
            saved
                .send(save_nonces(&nonces, &HashMap::from([("n".to_owned(), 1)])))
                .unwrap();
        });
        let outcome = hear.recv_timeout(Duration::from_secs(5));

        answer.send(()).unwrap();
        blocked.join().unwrap().unwrap();
        other.join().unwrap();

        assert!(outcome
            .expect("the nonces were saved while the settings waited")
            .is_ok());
    }

    /// While a save that gave up puts its secrets back, no other save of the file may start: it would write its own secret and the put-back would then undo it.
    #[test]
    fn a_save_that_gives_up_keeps_the_lock_while_it_puts_the_secrets_back() {
        let (_dir, path) = temp_file("give-up-lock");
        let (answered, hear) = std::sync::mpsc::channel();
        let (started, newer) = std::sync::mpsc::channel();
        let other = path.clone();
        let lost = move |_: String| {
            // A newer save of the same file, started while the put-back is under way, must wait for it.
            let (saved, saved_hear) = std::sync::mpsc::channel();

            started
                .send(std::thread::spawn(move || {
                    let _ = saved.send(write_owner_only(
                        &other,
                        || Ok("{}".to_owned()),
                        || {},
                        Wait::Here,
                        REAL_FILES,
                    ));
                }))
                .unwrap();
            answered
                .send(saved_hear.recv_timeout(Duration::from_millis(300)).is_err())
                .unwrap();
        };
        let waiting = write_owner_only(
            &path,
            || Ok("first".to_owned()),
            || {},
            Wait::Behind {
                landed: Box::new(|| {}),
                lost: Box::new(lost),
            },
            Files {
                rename: always_busy,
                held: is_busy,
                pause: Duration::ZERO,
            },
        )
        .unwrap()
        .expect("a held save finishes on another thread");

        waiting.join().unwrap();
        newer.recv().unwrap().join().unwrap();

        assert!(
            hear.recv().unwrap(),
            "a newer save ran while the secrets were being put back"
        );
    }

    static HOLD_FIRST: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

    fn held_while_asked(from: &Path, to: &Path) -> io::Result<()> {
        if HOLD_FIRST.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(io::Error::from(io::ErrorKind::ResourceBusy));
        }

        fs::rename(from, to)
    }

    fn is_busy(error: &io::Error) -> bool {
        error.kind() == io::ErrorKind::ResourceBusy
    }

    /// While save one waits for a held file, a later save that fails must neither change the file save one renames nor cancel it.
    #[test]
    fn a_later_save_that_fails_leaves_a_waiting_one_to_land() {
        for (index, name) in ["the file cannot be written", "the file cannot be replaced"]
            .into_iter()
            .enumerate()
        {
            let (_dir, path) = temp_file(&format!("later-fails-{index}"));
            let (told, hear) = std::sync::mpsc::channel();
            let (lost_told, lost_hear) = std::sync::mpsc::channel::<String>();

            HOLD_FIRST.store(true, std::sync::atomic::Ordering::SeqCst);

            let waiting = write_owner_only(
                &path,
                || Ok("first".to_owned()),
                || {},
                Wait::Behind {
                    landed: Box::new(move || told.send(()).unwrap()),
                    lost: Box::new(move |error| lost_told.send(error).unwrap()),
                },
                Files {
                    rename: held_while_asked,
                    held: is_busy,
                    pause: Duration::from_millis(5),
                },
            )
            .unwrap()
            .expect("a held save finishes on another thread");

            // The second save fails: at its text (the first case) or when it replaces the file (the second).
            let second = if index == 0 {
                write_owner_only(
                    &path,
                    || Err("cannot write".to_owned()),
                    || {},
                    Wait::Here,
                    REAL_FILES,
                )
            } else {
                write_owner_only(
                    &path,
                    || Ok("second".to_owned()),
                    || {},
                    Wait::Here,
                    files(storage_full),
                )
            };

            assert!(second.is_err(), "{name}");

            HOLD_FIRST.store(false, std::sync::atomic::Ordering::SeqCst);
            waiting.join().unwrap();

            assert_eq!(fs::read_to_string(&path).unwrap(), "first", "{name}");
            assert!(hear.try_recv().is_ok(), "{name}");
            assert!(lost_hear.try_recv().is_err(), "{name}");
        }
    }

    static RACE_CALLS: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
    type Hook = Box<dyn FnOnce() + Send>;
    static RACE_HOOK: Mutex<Option<Hook>> = Mutex::new(None);

    /// Held on every try; on the last it runs the hook first, which is a newer save that comes in just before the held one gives up.
    fn busy_with_a_save_before_the_end(error: &io::Error) -> bool {
        let calls = RACE_CALLS.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;

        if calls == RENAME_TRIES + 2 {
            if let Some(hook) = RACE_HOOK.lock().unwrap().take() {
                hook();
            }
        }

        is_busy(error)
    }

    /// A held save that gives up must not put its old secret back over the one a newer save of the same device has since stored.
    #[test]
    fn a_held_save_that_gives_up_leaves_the_secret_of_a_newer_save() {
        test_keychain::install();
        let (_dir, path) = temp_file("race");

        save(&path, &pairing("rc-1", "old-secret")).unwrap();

        let loaded = load(&path);
        let (told, hear) = std::sync::mpsc::channel::<String>();
        let newer = {
            let path = path.clone();

            Box::new(move || {
                save(&path, &pairing("rc-1", "newer-secret")).unwrap();
            })
        };

        *RACE_HOOK.lock().unwrap() = Some(newer);

        let waiting = save_over_with(
            &path,
            &loaded,
            &pairing("rc-1", "held-secret"),
            move |error| told.send(error).unwrap(),
            Files {
                rename: always_busy,
                held: busy_with_a_save_before_the_end,
                pause: Duration::ZERO,
            },
        )
        .unwrap()
        .expect("a held save finishes on another thread");

        waiting.join().unwrap();

        assert_eq!(keychain_get("rc-1").unwrap(), "newer-secret");
        assert_eq!(load(&path), pairing("rc-1", "newer-secret"));
        assert!(hear.try_recv().is_err());
    }

    #[test]
    fn opening_removes_the_temporary_files_of_saves_that_never_ended() {
        let (_dir, path) = temp_file("stale-temporaries");

        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path.with_extension("json.7.tmp"), "{}").unwrap();
        fs::write(path.with_extension("json.tmp"), "{}").unwrap();
        fs::write(path.with_file_name("other.json.7.tmp"), "{}").unwrap();

        open(&path).unwrap();

        assert!(!path.with_extension("json.7.tmp").exists());
        assert!(!path.with_extension("json.tmp").exists());
        assert!(path.with_file_name("other.json.7.tmp").exists());
    }

    #[test]
    fn a_failed_save_keeps_a_servers_previous_secret() {
        test_keychain::install();
        let (_dir, path) = temp_file("host-rollback");

        save(
            &path,
            &with_hosts("hb-desktop", "d", vec![host("hb-a", "old-secret")]),
        )
        .unwrap();
        let loaded = load(&path);

        assert!(save_over_with(
            &path,
            &loaded,
            &with_hosts("hb-desktop", "d", vec![host("hb-a", "new-secret")]),
            |_| {},
            files(storage_full)
        )
        .is_err());
        assert_eq!(keychain_get("hb-a").unwrap(), "old-secret");
    }

    #[test]
    fn a_servers_secret_stays_in_the_file_when_the_keychain_refuses() {
        test_keychain::install();
        let (_dir, path) = temp_file("host-fallback");
        let settings = with_hosts(
            "hf-desktop",
            "d",
            vec![host("unavailable-host", "fallback-secret")],
        );

        save(&path, &settings).unwrap();

        assert!(!holds("unavailable-host"));
        assert_eq!(load(&path), settings);
    }

    #[test]
    fn round_trips_owner_only() {
        test_keychain::install();
        let (_dir, path) = temp_file("store");
        let settings = Settings {
            allow_rules: vec!["fs_read".into()],
            pairing: Some(Pairing {
                account_label: "me".into(),
                device_id: "d".into(),
                secret: "s".into(),
            }),
            roots: vec!["/tmp".into()],
            ..Settings::default()
        };

        save(&path, &settings).unwrap();
        assert_eq!(load(&path), settings);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;

            assert_eq!(
                fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
    }

    #[test]
    fn the_shell_sandbox_is_required_unless_turned_off() {
        assert!(!Settings::default().allow_unsandboxed_shell);
        assert!(
            !serde_json::from_str::<Settings>(r#"{"roots":[]}"#)
                .unwrap()
                .allow_unsandboxed_shell
        );
    }

    #[test]
    fn the_shell_network_tier_reads_a_file_from_before_the_tiers() {
        let tier = |json: &str| {
            serde_json::from_str::<Settings>(json)
                .unwrap()
                .shell_network_tier()
        };

        assert_eq!(tier(r#"{}"#), NetworkTier::Off);
        assert_eq!(tier(r#"{"allowShellNetwork":false}"#), NetworkTier::Off);
        assert_eq!(tier(r#"{"allowShellNetwork":true}"#), NetworkTier::On);
        // The stored tier wins over the legacy switch.
        assert_eq!(
            tier(r#"{"allowShellNetwork":true,"shellNetwork":"dependencies"}"#),
            NetworkTier::Dependencies
        );
    }

    #[test]
    fn setting_the_tier_keeps_the_legacy_switch_in_step_for_an_older_build() {
        let mut settings = Settings::default();

        for (tier, legacy) in [
            (NetworkTier::On, true),
            (NetworkTier::Dependencies, false),
            (NetworkTier::Off, false),
        ] {
            settings.set_shell_network(tier);

            assert_eq!(settings.shell_network_tier(), tier);
            // An older build reads only the switch; "dependencies" must read as restricted there, never as on.
            assert_eq!(settings.allow_shell_network, legacy);

            let again: Settings =
                serde_json::from_str(&serde_json::to_string(&settings).unwrap()).unwrap();

            assert_eq!(again.shell_network_tier(), tier);
        }
    }

    #[test]
    fn a_missing_or_corrupt_file_reads_as_unpaired() {
        assert_eq!(
            load(Path::new("/nonexistent/neore/device.json")),
            Settings::default()
        );
    }

    /// A folder in the file's place is there and cannot be read, on every system and for every user.
    #[test]
    fn a_file_that_cannot_be_read_stays_and_is_never_saved_over() {
        let (_dir, path) = temp_file("unreadable");
        fs::create_dir_all(&path).unwrap();

        assert!(open(&path).is_err());
        assert!(save(&path, &Settings::default()).is_err());
        assert!(load_nonces(&path).is_err());
        assert!(path.is_dir());
        assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(), 1);
    }

    #[test]
    fn a_read_that_fails_once_is_tried_again() {
        let mut answers = vec![
            Ok(b"{}".to_vec()),
            Err(io::Error::from(io::ErrorKind::PermissionDenied)),
        ];

        assert_eq!(
            read_trying(|| answers.pop().unwrap()).unwrap(),
            Some(b"{}".to_vec())
        );
    }

    #[test]
    fn a_held_file_is_replaced_once_it_is_let_go_and_never_by_an_overtaken_save() {
        let held = |error: &io::Error| error.kind() == io::ErrorKind::ResourceBusy;
        let busy = || Some(Err(io::Error::from(io::ErrorKind::ResourceBusy)));
        let trying = |rename: &mut dyn FnMut() -> Option<io::Result<()>>| {
            rename_trying(rename, held, Duration::ZERO)
        };

        let mut left = 3;
        assert!(trying(&mut || {
            left -= 1;

            if left == 0 {
                Some(Ok(()))
            } else {
                busy()
            }
        })
        .unwrap());

        let mut first = true;
        assert!(!trying(&mut || if std::mem::take(&mut first) {
            busy()
        } else {
            None
        })
        .unwrap());

        let mut tries = 0;
        assert!(trying(&mut || {
            tries += 1;
            busy()
        })
        .is_err());
        assert_eq!(tries, RENAME_TRIES + 1);

        let mut tries = 0;
        assert!(trying(&mut || {
            tries += 1;
            Some(Err(io::Error::from(io::ErrorKind::StorageFull)))
        })
        .is_err());
        assert_eq!(tries, 1);
    }

    #[test]
    fn a_damaged_file_is_moved_aside_before_the_defaults_are_used() {
        let (_dir, path) = temp_file("damaged");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, "{ not json").unwrap();

        assert_eq!(load(&path), Settings::default());
        assert!(!path.exists());

        let aside = fs::read_dir(path.parent().unwrap())
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|name| name.starts_with("device.json.corrupt-"))
            .count();
        assert_eq!(aside, 1);
    }
}
