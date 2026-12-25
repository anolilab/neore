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
use std::sync::mpsc::channel;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;
use std::{fs, io, thread};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use super::sudo_prompts::SudoEnd;
use super::{append_audit, now_ms};
use crate::approval::TouchId;
use crate::hmac::to_hex;
use crate::store::Settings;
use crate::touch_id::{Held, Readiness, Sensor};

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
            Self::Refused => "deleted: sudo failed with it",
            Self::SwitchedOff => "deleted: the switch went off",
            Self::Unusable => "deleted: it could not be read",
        }
    }

    fn note(self) -> Option<&'static str> {
        match self {
            Self::Fingers => {
                Some("The saved password was deleted because the fingerprints of this Mac changed.")
            }
            Self::Refused => Some("The saved password was deleted because sudo failed with it."),
            Self::Unusable => {
                Some("The saved password was deleted because it could not be read any more.")
            }
            Self::Forgotten | Self::Pairing | Self::SwitchedOff => None,
        }
    }
}

/// How long anybody waits for the keychain, which can put a question before the person. The work goes on after that.
const KEYCHAIN_WAIT: Duration = Duration::from_secs(1);

/// Does what asks the keychain, and goes on without it when that takes longer.
pub(super) fn beside(task: impl FnOnce() + Send + 'static) {
    let (done, finished) = channel();

    thread::spawn(move || {
        task();
        let _ = done.send(());
    });

    let _ = finished.recv_timeout(KEYCHAIN_WAIT);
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
    /// Moves with every save and every deletion, so that what was asked before one saves, releases and deletes nothing after it.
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
    /// Held for a moment only, never while the sensor or the keychain is asked: the app's own thread takes it for the settings.
    state: Mutex<State>,
    /// Held while the item in the keychain is made or deleted, and taken before `state`.
    writing: Mutex<()>,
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
    ) -> Arc<Self> {
        let marker = data.join(MARKER);
        let saved = fs::read(&marker)
            .ok()
            .and_then(|text| serde_json::from_slice::<Marker>(&text).ok())
            .map(|marker| marker.fingers);
        let is_over = !allowed(settings) || saved.is_none();
        let vault = Arc::new(Self {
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
            writing: Mutex::default(),
        });

        if is_over {
            vault.delete(vault.lock(), Why::SwitchedOff);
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

    /// Ends the use of the saved password at once, and has the keychain delete it.
    fn delete(self: &Arc<Self>, mut state: MutexGuard<State>, why: Why) {
        let had = state.saved.take().is_some();

        state.epoch += 1;
        state.note = why.note().filter(|_| had).map(str::to_owned);
        // Without it nothing is read, and the next start deletes what the keychain did not.
        let _ = fs::remove_file(&self.marker);
        drop(state);

        let vault = Arc::clone(self);

        beside(move || vault.delete_item(had, why));
    }

    fn delete_item(&self, had: bool, why: Why) {
        let _writing = self.writing.lock().unwrap();

        // Another one was saved meanwhile, and took this one's place.
        if self.lock().saved.is_some() {
            return;
        }

        let deleted = self.sensor.forget(&self.account);

        if let Err(error) = &deleted {
            eprintln!("[sudo] the saved password could not be deleted: {error}");
            self.lock().note = Some(format!(
                "The saved password is not used any more, but the keychain did not delete it ({error}). Neore tries again when it starts. You can delete “Neore sudo password” in Keychain Access."
            ));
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
    fn look(self: &Arc<Self>) -> Option<String> {
        let readiness = self.sensor.readiness();
        let state = self.lock();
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

    /// Why this Mac or this build can never do it.
    pub(super) fn missing(&self) -> Option<String> {
        match self.sensor.readiness() {
            Readiness::Missing(reason) => Some(reason),
            Readiness::Ready { .. } | Readiness::NoFingers | Readiness::NotNow(_) => None,
        }
    }

    pub(super) fn view(self: &Arc<Self>) -> TouchIdView {
        let unavailable = self.look();
        let state = self.lock();

        TouchIdView {
            allowed: state.allowed,
            note: state.note.clone(),
            saved: state.saved.is_some(),
            unavailable,
        }
    }

    /// What the question for a password offers, and the epoch it is asked under.
    pub(super) fn offer(self: &Arc<Self>) -> (Option<TouchId>, u64) {
        let allowed = self.lock().allowed;
        // Asked only for those who switched it on.
        let ready = allowed && self.look().is_none();
        let state = self.lock();
        let offered = (ready && state.allowed).then(|| {
            if state.saved.is_some() {
                TouchId::Release
            } else {
                TouchId::Save
            }
        });

        (offered, state.epoch)
    }

    /// The settings were changed. They are read here, so that of two changes at once the last one counts.
    pub(super) fn settings_changed(self: &Arc<Self>, settings: impl FnOnce() -> Settings) {
        let mut state = self.lock();
        let settings = settings();
        let (now, device) = (allowed(&settings), device(&settings));
        let why = if device != state.device {
            Some(Why::Pairing)
        } else if state.allowed && !now {
            Some(Why::SwitchedOff)
        } else {
            None
        };

        state.allowed = now;
        state.device = device;

        match why {
            Some(why) if state.saved.is_some() => self.delete(state, why),
            // One that is being saved now belongs to what was before.
            Some(_) => state.epoch += 1,
            None => {}
        }
    }

    pub(super) fn wipe(self: &Arc<Self>, why: Why) {
        self.delete(self.lock(), why);
    }

    /// `sudo` failed with the password that was saved as `record`. Another one saved since stays.
    pub(super) fn refused(self: &Arc<Self>, record: u64) {
        let state = self.lock();

        if state.epoch == record {
            self.delete(state, Why::Refused);
        }
    }

    /// Saves `password`, which `sudo` just accepted, unless anything was saved, switched off or deleted since `epoch`. Its number for
    /// [`Self::refused`].
    pub(super) fn save(&self, password: &str, epoch: u64) -> Option<u64> {
        let _writing = self.writing.lock().unwrap();
        let device = {
            let state = self.lock();

            if !state.allowed || state.epoch != epoch {
                return None;
            }

            state.device.clone()
        };
        let sealed = self.seal(password, &device);
        let mut state = self.lock();

        if state.epoch == epoch {
            // Before the marker nothing uses the item.
            let saved = sealed.and_then(|fingers| {
                let marker = Marker { fingers };

                write_marker(&self.marker, &marker).map_err(|error| error.to_string())?;

                Ok(marker.fingers)
            });

            match saved {
                Ok(fingers) => {
                    state.epoch += 1;
                    state.note = None;
                    state.saved = Some(fingers);
                    self.record("saved");

                    return Some(state.epoch);
                }
                Err(error) => {
                    state.note = Some(format!("The password was not saved: {error}."));
                    let _ = fs::remove_file(&self.marker);
                }
            }
        }

        drop(state);

        let _ = self.sensor.forget(&self.account);

        None
    }

    /// The password into the keychain. Which fingerprints it belongs to.
    fn seal(&self, password: &str, device: &str) -> Result<String, String> {
        let Readiness::Ready { fingers } = self.sensor.readiness() else {
            return Err("Touch ID is not ready".into());
        };
        let sealed = self
            .sensor
            .seal(password.as_bytes(), &self.binding(device))?;

        self.sensor.forget(&self.account)?;
        self.sensor.keep(&self.account, &sealed)?;

        Ok(self.fingers(device, &fingers))
    }

    /// Asks for a finger and gives the saved password for it, as long as something is `waiting`, with its number for
    /// [`Self::refused`].
    pub(super) fn release(
        self: &Arc<Self>,
        reason: &str,
        waiting: &(dyn Fn() -> bool + Sync),
    ) -> Result<(Zeroizing<String>, u64), Held> {
        let Ok(_one) = self.sensing.try_lock() else {
            return Err(Held::NotNow("Touch ID is asked already.".into()));
        };

        if let Some(reason) = self.look() {
            return Err(Held::NotNow(reason));
        }

        let (binding, epoch) = {
            let state = self.lock();

            if !state.allowed || state.saved.is_none() {
                return Err(Held::Unusable);
            }

            (self.binding(&state.device), state.epoch)
        };
        let opened = match self.sensor.kept(&self.account) {
            Ok(Some(sealed)) => self.sensor.open(&sealed, &binding, reason, &|| {
                waiting() && self.lock().epoch == epoch
            }),
            Ok(None) => Err(Held::Unusable),
            // The person said no to the keychain, or it is locked: nothing is wrong with what is saved.
            Err(error) => Err(Held::NotNow(format!(
                "The keychain did not give the saved password ({error})."
            ))),
        };

        // A key whose fingerprints changed says only that it did not work.
        if opened.is_err() {
            self.look();
        }

        let state = self.lock();

        if state.epoch != epoch {
            return Err(if state.allowed && state.saved.is_none() {
                Held::Unusable
            } else {
                Held::Cancelled
            });
        }

        match opened
            .map(|bytes| std::str::from_utf8(&bytes).map(|text| Zeroizing::new(text.to_owned())))
        {
            Ok(Ok(password)) => Ok((password, epoch)),
            Ok(Err(_)) | Err(Held::Unusable) => {
                self.delete(state, Why::Unusable);

                Err(Held::Unusable)
            }
            Err(held) => Err(held),
        }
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
