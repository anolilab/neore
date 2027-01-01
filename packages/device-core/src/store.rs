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
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};

use super::acp::{AcpAgent, AcpConsent, EnvVars};
use super::acp_worktree::{AcpWorktree, FolderFeatures, UpdatedFolder};
use super::mcp::McpServerConfig;
use super::project_settings::files::TrustedFiles;
use super::sandbox::NetworkTier;
use super::state_file::{
    self, remove_temporaries, write_owner_only, Files, Kept, State, Wait, REAL_FILES,
};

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

/// A deletion the backend has to confirm, and the key that signs it: that of a pairing that may be gone from this computer by now. It signs nothing else.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OwedErasure {
    pub device_id: String,
    /// Empty once the keychain holds it; present in the file only as a fallback.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub secret: String,
    /// When the switch or the tick went off, in milliseconds since 1970.
    pub since: u64,
    /// Whose rows are to go ([`crate::token_usage::Source::name`]); absent for all this computer sent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    /// The first of the answers since which the backend has said nothing but that it does not know this computer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unknown_since: Option<u64>,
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
    /// The person lets an API key of theirs start a coding agent here and send it messages. The value is the id of this switch-on: a call names
    /// the one it was signed under, so what was signed before a switch-off never runs after the next switch-on. `None` (off) unless switched on in
    /// the local window; a signed call cannot change it, and a pairing or an unpair switches it off.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_starts: Option<String>,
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
    /// What the files of each trusted project held when the person trusted them, by folder id: a prompt of an API key leaves only while they still do
    /// (`project_settings/files.rs`). None for a project that was trusted before they were kept, or whose files could not all be read.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub acp_project_files: BTreeMap<String, TrustedFiles>,
    /// The folders, by id, whose new worktrees start from what the folder has: the desktop does not fetch their branch first. Not one of the
    /// switches above: it takes something away and is no consent, so it outlasts a folder's approvals and a pairing. Forgotten, it would be on again.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub start_from_local: BTreeSet<String>,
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
    /// When the person switched on, in the local window, that this computer tells their account what coding agents used here
    /// (`engine/agent_usage.rs`), in milliseconds since 1970. Off unless switched on there, and off again by a pairing or an unpair.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_usage_since: Option<u64>,
    /// Which agents it tells of ([`crate::token_usage::Source::name`]), each with when the person ticked it. Absent in a file from before there was a choice: what
    /// the switch asked for then. A name a newer version wrote is kept and means nothing here.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_usage_sources: Option<BTreeMap<String, u64>>,
    /// What it told of before it was switched off, which the backend has not confirmed to have deleted yet.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub agent_usage_owed: Vec<OwedErasure>,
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

/// Reads the settings file. A damaged one is set aside, not overwritten: it may be the only copy of the pairing, the folders and the rules.
fn read_file(path: &Path) -> Result<State<Settings>, Kept> {
    state_file::read(path, |bytes| {
        // Line and column only: serde's message can quote a stored value, and the file holds secrets.
        serde_json::from_slice(bytes).map_err(|error| {
            format!(
                "parse error at line {} column {}",
                error.line(),
                error.column()
            )
        })
    })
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

/// Every secret a settings value holds, by the device id it belongs to: the pairing's, each server's and each owed deletion's.
fn secrets_mut(settings: &mut Settings) -> Vec<(&str, &mut String)> {
    let paired = settings
        .pairing
        .iter_mut()
        .map(|pairing| (pairing.device_id.as_str(), &mut pairing.secret));
    let hosts = settings
        .hosts
        .iter_mut()
        .map(|host| (host.device_id.as_str(), &mut host.secret));
    let owed = settings
        .agent_usage_owed
        .iter_mut()
        .map(|owed| (owed.device_id.as_str(), &mut owed.secret));

    paired.chain(hosts).chain(owed).collect()
}

/// The device ids whose secrets a settings value keeps in the keychain.
fn device_ids(settings: &Settings) -> Vec<&str> {
    settings
        .pairing
        .iter()
        .map(|pairing| pairing.device_id.as_str())
        .chain(settings.hosts.iter().map(|host| host.device_id.as_str()))
        .chain(
            settings
                .agent_usage_owed
                .iter()
                .map(|owed| owed.device_id.as_str()),
        )
        .collect()
}

/// Reads the settings, moving a secret found in the file into the keychain. A
/// keychain that cannot be read keeps the pairing with an empty secret (calls
/// fail closed) and retries on the next load, rather than unpairing. An error means that the file is there and could not be
/// read: whoever goes on without it must not save over it.
pub fn open(path: &Path) -> Result<State<Settings>, Kept> {
    remove_temporaries(path);

    let mut settings = match read_file(path)? {
        State::Read(settings) => settings,
        other => return Ok(other),
    };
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

    Ok(State::Read(settings))
}

#[cfg(test)]
pub fn load(path: &Path) -> Settings {
    open(path).unwrap().value().unwrap_or_default()
}

pub fn save(path: &Path, settings: &Settings) -> Result<(), String> {
    let previous = read_file(path)
        .map_err(|error| error.to_string())?
        .value()
        .unwrap_or_default();

    save_over(path, &previous, settings, |_| {})
}

/// The devices a save took out of the settings while the file, held by another program, still named them, by file. Such a save may never land: a newer
/// one can overtake it. So the next save that does land takes their secrets with it. Touched only under the lock of the file's saves.
static TAKEN_OUT: Mutex<BTreeMap<PathBuf, BTreeSet<String>>> = Mutex::new(BTreeMap::new());

/// Writes the settings over the ones they replace. The engine passes the settings it holds in memory, so a save
/// does not reread the file. `ended` is told once the save is on disk, and of one that was let through and then did not reach the file, from
/// another thread ([`Wait::Behind`]); by then the secrets it had changed are back as they were. Not of an error that is returned.
pub fn save_over(
    path: &Path,
    previous: &Settings,
    settings: &Settings,
    ended: impl Fn(Result<(), String>) + Send + Sync + 'static,
) -> Result<(), String> {
    save_over_with(path, previous, settings, ended, REAL_FILES).map(|_| ())
}

/// [`save_over`] on the given file operations. The thread that finishes a held save, if there is one, is returned.
fn save_over_with(
    path: &Path,
    previous: &Settings,
    settings: &Settings,
    ended: impl Fn(Result<(), String>) + Send + Sync + 'static,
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
    let on_lost = {
        let overwritten = Arc::clone(&overwritten);

        move || restore_secrets(&overwritten)
    };
    // Nothing was changed: what this save took out is still in the settings.
    let undo = {
        let (overwritten, file, removed) =
            (Arc::clone(&overwritten), path.to_owned(), removed.clone());

        move || {
            restore_secrets(&overwritten);

            if let Some(taken_out) = TAKEN_OUT.lock().unwrap().get_mut(&file) {
                taken_out.retain(|id| !removed.contains(id));
            }
        }
    };
    let ended = Arc::new(ended);
    let file = path.to_owned();
    let named: BTreeSet<String> = after.iter().map(|id| (*id).to_owned()).collect();
    let on_landed = Arc::clone(&ended);
    let wait = Wait::Behind {
        landed: Box::new(move || {
            let earlier = TAKEN_OUT.lock().unwrap().remove(&file).unwrap_or_default();

            for device_id in earlier.iter().filter(|id| !named.contains(*id)) {
                keychain_delete(device_id);
            }

            on_landed(Ok(()));
        }),
        lost: Box::new(move |error| {
            on_lost();
            ended(Err(error));
        }),
    };
    // Under the lock of the file's saves, so no other save's keychain writes or put-backs come between this one's.
    let text = || {
        let mut stored = settings.clone();

        TAKEN_OUT
            .lock()
            .unwrap()
            .entry(path.to_owned())
            .or_default()
            .extend(removed);

        *overwritten.lock().unwrap() = device_ids(&stored)
            .into_iter()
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

    write_owner_only(path, text, undo, wait, files)
}

fn restore_secrets(overwritten: &Mutex<Vec<(String, String)>>) {
    for (device_id, secret) in overwritten.lock().unwrap().iter() {
        let _ = keychain_set(device_id, secret);
    }
}

/// The envelope nonces seen so far, as `nonce → expiresAt`.
pub fn load_nonces(path: &Path) -> Result<State<HashMap<String, u64>>, Kept> {
    state_file::read(path, |bytes| {
        serde_json::from_slice(bytes).map_err(|_| "not a list of calls".into())
    })
}

/// Like [`load_nonces`], but a damaged file is an error too and stays where it is, so every later start is refused as well: an empty
/// history would let a call that was already accepted be accepted again. A missing file is a new start.
pub fn load_nonces_strict(path: &Path) -> Result<HashMap<String, u64>, String> {
    match state_file::read_state(path) {
        Ok(Some(bytes)) => {
            serde_json::from_slice(&bytes).map_err(|_| format!("{} is damaged", path.display()))
        }
        Ok(None) => Ok(HashMap::new()),
        Err(error) => Err(format!("{} could not be read: {error}", path.display())),
    }
}

pub fn save_nonces(path: &Path, nonces: &HashMap<String, u64>) -> Result<(), String> {
    let text = serde_json::to_string(nonces).map_err(|error| error.to_string())?;

    write_owner_only(path, || Ok(text), || {}, Wait::Here, REAL_FILES).map(|_| ())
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
mod tests;
