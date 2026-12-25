//! The `sudo` password for coding agents, saved for Touch ID: a choice of the person's own (`Settings::sudo_touch_id`), off by
//! default, on a Mac only. This is the one place where a `sudo` password outlives the app's memory.
//!
//! **What is saved.** The password that `sudo` just accepted, when the person ticked that, encrypted under a key that this Mac's
//! Secure Enclave made for it (`crate::touch_id`). The key works only with a finger that was set up when it was made. The result
//! is one item in the login keychain of this Mac, which is not synced and which macOS hands to this app alone without a question.
//! It is bound to the user, the computer, this app's data folder and the pairing (`Vault::binding`).
//!
//! **When it is read.** Only for the question the window shows, after a click there, and with a finger for that one command.
//!
//! **When it goes.** With the switch, with the switch for `sudo` itself, on a pairing or an unpair, when the person has it
//! forgotten, when `sudo` refuses it, and when the fingerprints of this Mac are not the ones it was saved under. The file beside
//! it (`MARKER`) only says that a saved password may be used: without it nothing is read, and the start removes what is left.
//!
//! No text made here holds the password: not a note, an error or a line of the audit log.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::{fs, io};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use super::sudo_prompts::SudoEnd;
use super::{append_audit, now_ms};
use crate::approval::TouchId;
use crate::hmac::to_hex;
use crate::store::Settings;
use crate::touch_id::{Held, Readiness, Sensor};

pub(super) const SERVICE: &str = "dev.neore.sudo";
const MARKER: &str = "sudo-touch-id.json";

/// Why a saved password goes, for the audit log and, where the person did not do it themselves, for the window.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Why {
    Fingers,
    Forgotten,
    Pairing,
    Refused,
    SwitchedOff,
    Unusable,
}

impl From<SudoEnd> for Why {
    fn from(end: SudoEnd) -> Self {
        match end {
            SudoEnd::Forgotten => Self::Forgotten,
            SudoEnd::Pairing => Self::Pairing,
            SudoEnd::SwitchedOff => Self::SwitchedOff,
        }
    }
}

impl Why {
    fn record(self) -> &'static str {
        match self {
            Self::Fingers => "deleted: the fingerprints changed",
            Self::Forgotten => "deleted: forgotten by the person",
            Self::Pairing => "deleted: the pairing changed",
            Self::Refused => "deleted: sudo did not accept it",
            Self::SwitchedOff => "deleted: the switch went off",
            Self::Unusable => "deleted: it could not be read",
        }
    }

    fn note(self) -> Option<&'static str> {
        match self {
            Self::Fingers => {
                Some("The saved password was deleted because the fingerprints of this Mac changed.")
            }
            Self::Refused => Some("The saved password was deleted because sudo did not accept it."),
            Self::Unusable => {
                Some("The saved password was deleted because it could not be read any more.")
            }
            Self::Forgotten | Self::Pairing | Self::SwitchedOff => None,
        }
    }
}

/// What the settings show.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TouchIdView {
    pub allowed: bool,
    /// What happened to the saved password since the app started, when the person did not do it themselves.
    pub note: Option<String>,
    /// A password is saved now.
    pub saved: bool,
    /// Why it cannot be used at the moment, in the person's words.
    pub unavailable: Option<String>,
}

#[derive(Deserialize, Serialize)]
struct Marker {
    fingers: String,
}

#[derive(Default)]
struct State {
    allowed: bool,
    /// The paired device id, or nothing.
    device: String,
    /// Moves with every deletion, so that what was asked before one saves and releases nothing after it.
    epoch: u64,
    note: Option<String>,
    /// Which fingerprints the saved password belongs to.
    saved: Option<String>,
}

pub(super) struct Vault {
    account: String,
    audit: PathBuf,
    marker: PathBuf,
    /// One finger at a time.
    sensing: Mutex<()>,
    sensor: Arc<dyn Sensor>,
    state: Mutex<State>,
}

/// The computer's own id, as the system tells it.
fn computer() -> String {
    #[cfg(target_os = "macos")]
    {
        let mut id = [0u8; 16];
        let wait = libc::timespec {
            tv_sec: 1,
            tv_nsec: 0,
        };

        // SAFETY: a buffer of the 16 bytes the call writes, and a live `timespec`.
        if unsafe { libc::gethostuuid(id.as_mut_ptr(), &raw const wait) } == 0 {
            return to_hex(&id);
        }
    }

    String::new()
}

fn entry(account: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(SERVICE, account).map_err(|error| error.to_string())
}

/// Deletes the item, and looks whether it is gone: the keychain does not say so itself.
fn delete_item(account: &str) -> Result<(), String> {
    match entry(account)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => {}
        Err(error) => return Err(error.to_string()),
    }

    match entry(account)?.get_secret() {
        Err(keyring::Error::NoEntry) => Ok(()),
        Err(error) => Err(error.to_string()),
        Ok(_) => Err("it is still in the keychain".into()),
    }
}

fn write_marker(path: &Path, marker: &Marker) -> io::Result<()> {
    use std::os::unix::fs::OpenOptionsExt;

    let _ = fs::remove_file(path);

    serde_json::to_writer(
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(path)?,
        marker,
    )
    .map_err(io::Error::from)
}

impl Vault {
    /// Takes up what an earlier run saved, and removes what no switch or marker stands for any more.
    pub(super) fn open(
        data: &Path,
        audit: &Path,
        settings: &Settings,
        sensor: Arc<dyn Sensor>,
    ) -> Self {
        let marker = data.join(MARKER);
        let saved = fs::read(&marker)
            .ok()
            .and_then(|text| serde_json::from_slice::<Marker>(&text).ok())
            .map(|marker| marker.fingers);
        let vault = Self {
            // Two installs on one Mac (a development build beside the released one) each have their own.
            account: to_hex(&Sha256::digest(data.to_string_lossy().as_bytes())[..16]),
            audit: audit.to_owned(),
            marker,
            sensing: Mutex::default(),
            sensor,
            state: Mutex::new(State {
                allowed: allowed(settings),
                device: device(settings),
                saved,
                ..State::default()
            }),
        };

        {
            let mut state = vault.lock();

            if !state.allowed || state.saved.is_none() {
                vault.delete(&mut state, Why::SwitchedOff);
            }
        }

        vault
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap()
    }

    /// Everything the saved password belongs to. One that is read under any other is no password.
    fn binding(&self, device: &str) -> Vec<u8> {
        // SAFETY: takes nothing and cannot fail.
        let user = unsafe { libc::geteuid() };

        serde_json::json!([
            "neore sudo password",
            1,
            user,
            computer(),
            self.account,
            device
        ])
        .to_string()
        .into_bytes()
    }

    /// Which fingerprints these are, in a form that says nothing about them outside this record.
    fn fingers(&self, device: &str, fingers: &[u8]) -> String {
        to_hex(
            &Sha256::new()
                .chain_update(self.binding(device))
                .chain_update(fingers)
                .finalize(),
        )
    }

    fn delete(&self, state: &mut State, why: Why) {
        let had = state.saved.take().is_some();
        let deleted = delete_item(&self.account);

        state.epoch += 1;
        // Gone or not, it is not used any more, and the next start tries again.
        let _ = fs::remove_file(&self.marker);
        state.note = match &deleted {
            Ok(()) => why.note().filter(|_| had).map(str::to_owned),
            Err(error) => Some(format!(
                "The saved password is not used any more, but the keychain did not delete it ({error}). Neore tries again when it starts. You can delete “{SERVICE}” in Keychain Access."
            )),
        };

        if let Err(error) = &deleted {
            eprintln!("[sudo] the saved password could not be deleted: {error}");
        }

        if had {
            self.record(match deleted {
                Ok(()) => why.record(),
                Err(_) => "not used any more: the keychain did not delete it",
            });
        }
    }

    fn record(&self, decision: &str) {
        append_audit(
            &self.audit,
            &serde_json::json!({
                "at": now_ms(),
                "decision": decision,
                "detail": "the password saved for Touch ID",
                "status": "done",
                "tool": "sudo_touch_id",
            }),
        );
    }

    /// Deletes a password whose fingerprints are not the ones of this Mac any more. Why it cannot be read now, if so.
    fn look(&self, state: &mut State) -> Option<String> {
        let readiness = self.sensor.readiness();
        let changed = match (&readiness, &state.saved) {
            (Readiness::Ready { fingers }, Some(saved)) => {
                self.fingers(&state.device, fingers) != *saved
            }
            (Readiness::NoFingers, Some(_)) => true,
            _ => false,
        };

        if changed {
            self.delete(state, Why::Fingers);
        }

        match readiness {
            Readiness::Ready { .. } => None,
            Readiness::NoFingers => Some(
                "No fingerprint is set up on this Mac. Add one in System Settings under Touch ID & Password."
                    .into(),
            ),
            Readiness::NotNow(reason) | Readiness::Missing(reason) => Some(reason),
        }
    }

    pub(super) fn view(&self) -> TouchIdView {
        let mut state = self.lock();
        let unavailable = self.look(&mut state);

        TouchIdView {
            allowed: state.allowed,
            note: state.note.clone(),
            saved: state.saved.is_some(),
            unavailable,
        }
    }

    /// What the question for a password offers, and the epoch it is asked under.
    pub(super) fn offer(&self) -> (Option<TouchId>, u64) {
        let mut state = self.lock();
        let offered = (state.allowed && self.look(&mut state).is_none()).then(|| {
            if state.saved.is_some() {
                TouchId::Release
            } else {
                TouchId::Save
            }
        });

        (offered, state.epoch)
    }

    /// The settings were changed. `why`: the change ends what is saved, whatever they say by now. They are read here, so that of
    /// two changes at once the last one counts.
    pub(super) fn settings_changed(&self, why: Option<Why>, settings: impl FnOnce() -> Settings) {
        let mut state = self.lock();
        let settings = settings();
        let (now, device) = (allowed(&settings), device(&settings));

        if let Some(why) = why
            .or((device != state.device).then_some(Why::Pairing))
            .or((state.allowed && !now).then_some(Why::SwitchedOff))
        {
            self.delete(&mut state, why);
        }

        state.allowed = now;
        state.device = device;
    }

    pub(super) fn wipe(&self, why: Why) {
        self.delete(&mut self.lock(), why);
    }

    /// Saves `password`, which `sudo` just accepted, unless anything was switched off or deleted since `epoch`.
    pub(super) fn save(&self, password: &str, epoch: u64) {
        let mut state = self.lock();

        if !state.allowed || state.epoch != epoch {
            return;
        }

        match self.try_save(&state, password) {
            Ok(fingers) => {
                state.saved = Some(fingers);
                state.note = None;
                self.record("saved");
            }
            Err(error) => {
                self.delete(&mut state, Why::Unusable);

                // A failed deletion is the more important thing to say.
                if state.note.is_none() {
                    state.note = Some(format!("The password was not saved: {error}."));
                }
            }
        }
    }

    fn try_save(&self, state: &State, password: &str) -> Result<String, String> {
        let Readiness::Ready { fingers } = self.sensor.readiness() else {
            return Err("Touch ID is not ready".into());
        };
        let sealed = self
            .sensor
            .seal(password.as_bytes(), &self.binding(&state.device))?;
        let fingers = self.fingers(&state.device, &fingers);

        // An item that is there already keeps the list of programs that may read it, whoever put it there.
        delete_item(&self.account)?;
        entry(&self.account)?
            .set_secret(&sealed)
            .map_err(|error| error.to_string())?;
        write_marker(
            &self.marker,
            &Marker {
                fingers: fingers.clone(),
            },
        )
        .map_err(|error| error.to_string())?;

        Ok(fingers)
    }

    /// Asks for a finger and gives the saved password for it, as long as something is `waiting`.
    pub(super) fn release(
        &self,
        reason: &str,
        waiting: &(dyn Fn() -> bool + Sync),
    ) -> Result<Zeroizing<String>, Held> {
        let Ok(_one) = self.sensing.try_lock() else {
            return Err(Held::NotNow("Touch ID is asked already.".into()));
        };
        let (sealed, binding, epoch) = {
            let mut state = self.lock();

            if let Some(reason) = self.look(&mut state) {
                return Err(Held::NotNow(reason));
            }

            if !state.allowed || state.saved.is_none() {
                return Err(Held::Unusable);
            }

            match entry(&self.account).and_then(|entry| match entry.get_secret() {
                Ok(sealed) => Ok(Some(sealed)),
                Err(keyring::Error::NoEntry) => Ok(None),
                Err(error) => Err(error.to_string()),
            }) {
                Ok(Some(sealed)) => (sealed, self.binding(&state.device), state.epoch),
                Ok(None) => {
                    self.delete(&mut state, Why::Unusable);

                    return Err(Held::Unusable);
                }
                // The person said no to the keychain, or it is locked: nothing is wrong with what is saved.
                Err(error) => {
                    return Err(Held::NotNow(format!(
                        "The keychain did not give the saved password ({error})."
                    )));
                }
            }
        };
        let is_current = || self.lock().epoch == epoch;
        // Not under the lock: whoever deletes the password must not wait for a finger.
        let opened = self
            .sensor
            .open(&sealed, &binding, reason, &|| waiting() && is_current());
        let mut state = self.lock();

        if state.epoch != epoch {
            return Err(Held::Cancelled);
        }

        // A key whose fingerprints changed says only that it did not work.
        if opened.is_err() {
            self.look(&mut state);

            if state.saved.is_none() {
                return Err(Held::Unusable);
            }
        }

        match opened
            .map(|bytes| std::str::from_utf8(&bytes).map(|text| Zeroizing::new(text.to_owned())))
        {
            Ok(Ok(password)) => Ok(password),
            Ok(Err(_)) | Err(Held::Unusable) => {
                self.delete(&mut state, Why::Unusable);

                Err(Held::Unusable)
            }
            Err(held) => Err(held),
        }
    }
}

#[cfg(test)]
impl Vault {
    pub(super) fn account(&self) -> String {
        self.account.clone()
    }

    pub(super) fn with_account(mut self, account: &str) -> Self {
        self.account = account.to_owned();
        self
    }
}

fn allowed(settings: &Settings) -> bool {
    settings.sudo_prompts && settings.sudo_touch_id
}

fn device(settings: &Settings) -> String {
    settings
        .pairing
        .as_ref()
        .map_or_else(String::new, |pairing| pairing.device_id.clone())
}
