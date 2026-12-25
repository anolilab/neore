//! Whether a call is the paired backend's, for this machine, and new: [`Service::judge`], which `work.rs` asks before
//! anything else is looked at. What the owner allows is judged after it (`rules.rs`).
//!
//! The checks are the paired side's own (`envelope::verify_call`): the HMAC under this device's secret in the
//! `call` domain, the device id the payload names, its expiry, and a one-time nonce that survives a restart.

use std::path::Path;

use serde_json::Value;
use zeroize::Zeroizing;

use crate::envelope::{verify_call, NonceSet, Signed};

/// Holds this pairing's run lock until dropped. The used-nonce history is one process's memory plus one file, so two
/// `neore-host run` processes on the same pairing could each accept the same call; the second one is refused.
const LOCK_FILE: &str = "run.lock";

pub struct RunLock {
    file: std::fs::File,
}

impl Drop for RunLock {
    fn drop(&mut self) {
        // As for the vault's lock: a child that is just being started must not keep it.
        let _ = self.file.unlock();
    }
}

impl RunLock {
    pub fn acquire(dir: &Path) -> Result<Self, String> {
        // The vault refuses a folder others can enter, so a missing one is made owner-only here too.
        super::vault::ensure_private_dir(dir)?;

        let path = dir.join(LOCK_FILE);
        let file = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(&path)
            .map_err(|error| format!("{} could not be opened: {error}", path.display()))?;

        // `pair`, `run` and `unpair` all hold this lock, and `pair` holds it while it waits for approval, so a held lock
        // does not say which one has it.
        file.try_lock().map_err(|error| match error {
            std::fs::TryLockError::WouldBlock => {
                "another neore-host command (pair, run or unpair) is using this pairing; let it finish or stop it first (`neore-host service status` says whether the service runs)"
                    .to_owned()
            }
            std::fs::TryLockError::Error(error) => {
                format!("{} could not be locked: {error}", path.display())
            }
        })?;

        Ok(RunLock { file })
    }

    /// Whether a `run` holds the pairing in `dir`, found without creating anything: a missing lock file means no run
    /// has ever held it.
    pub fn is_held(dir: &Path) -> Result<bool, String> {
        let path = dir.join(LOCK_FILE);

        match std::fs::OpenOptions::new().write(true).open(&path) {
            Ok(file) => {
                let held = file.try_lock().is_err();
                let _ = file.unlock();

                Ok(held)
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(error) => Err(format!("{} could not be opened: {error}", path.display())),
        }
    }
}

pub struct Service {
    device_id: String,
    nonces: NonceSet,
    secret: Zeroizing<String>,
}

/// A call this device accepted: signed for it, in time and never seen before. Not yet that it may run.
#[derive(Debug, PartialEq, Eq)]
pub struct Accepted {
    pub call_id: String,
    /// The chat it came from, which a write is held to (`reads.rs`).
    pub chat: Option<String>,
    pub expires_at: u64,
    pub input: Value,
    /// The chat had read content from outside before it asked.
    pub tainted: bool,
    pub tool: String,
}

impl Service {
    /// `nonce_file` keeps the used nonces across restarts, so a replay inside an envelope's window is refused after
    /// the process is restarted too. A file that exists but is unreadable or damaged is an error, not an empty
    /// history: starting on it would accept a call again that was already accepted.
    pub fn new(device_id: &str, secret: &str, nonce_file: &Path, now: u64) -> Result<Self, String> {
        let nonces = NonceSet::persisted_strict(nonce_file, now).map_err(|reason| {
            format!("{reason}; delete it to start with an empty history once every call signed before now has expired")
        })?;

        Ok(Service {
            device_id: device_id.to_owned(),
            nonces,
            secret: Zeroizing::new(secret.to_owned()),
        })
    }

    /// Whether `signed` is a call the backend signed for THIS device. The error is the refusal's reason; it never
    /// echoes the payload or the signature.
    pub fn judge(&mut self, signed: &Signed, now: u64) -> Result<Accepted, String> {
        let call = verify_call(&self.secret, &self.device_id, signed, now, &mut self.nonces)?;

        Ok(Accepted {
            call_id: call.call_id,
            chat: call.thread_id,
            expires_at: call.expires_at,
            input: call.input,
            tainted: !call.tainted_by.is_empty(),
            tool: call.tool,
        })
    }
}

#[cfg(test)]
#[path = "serve_tests.rs"]
mod tests;
