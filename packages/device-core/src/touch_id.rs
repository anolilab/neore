//! What the app needs of a Mac's Touch ID to keep the `sudo` password for coding agents (`engine/sudo_touch_id.rs`): encrypt it
//! under a key of the Secure Enclave that only a finger releases, and read it back with one.
//!
//! The Mac's side is in the addon (`packages/device-core-node/src/touch_id.{rs,swift}`): only the desktop app has a window to ask
//! in, so `neore-host` links none of it. The tests put their own in.

pub use zeroize::Zeroizing;

/// What the sensor can do now.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Readiness {
    /// `fingers` stands for the fingerprints this Mac knows: it is another one as soon as one is added or removed.
    Ready { fingers: Vec<u8> },
    /// No fingerprint is set up (any more).
    NoFingers,
    /// Not at the moment, in the person's words: the lid is closed, or it is locked after too many tries.
    NotNow(String),
    /// Not on this Mac or with this build of the app, in the person's words.
    Missing(String),
}

/// Why nothing was released.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Held {
    /// The person cancelled, or nothing waits for it any more. What is saved is as good as before.
    Cancelled,
    /// The finger was not taken this time, in the person's words. What is saved is as good as before.
    NotNow(String),
    /// What is saved can never be read again: the fingerprints changed, or it is not from this Mac, user or pairing.
    Unusable,
}

/// A Mac's Touch ID, Secure Enclave and login keychain. Nothing here may be called while the engine holds a lock that the app's own
/// thread waits for: macOS can put a question of its own before the person.
pub trait Sensor: Send + Sync {
    /// Asks nobody.
    fn readiness(&self) -> Readiness;

    /// `secret` encrypted under a new key of this Mac's Secure Enclave, which works only for a finger set up now. Asks nobody.
    /// `context` is not secret, and [`Self::open`] must name the same.
    fn seal(&self, secret: &[u8], context: &[u8]) -> Result<Vec<u8>, String>;

    /// Asks for a finger, and reads what [`Self::seal`] made. `reason` is what macOS says it is for. The question goes as soon as
    /// nothing is `waiting` for it.
    fn open(
        &self,
        sealed: &[u8],
        context: &[u8],
        reason: &str,
        waiting: &(dyn Fn() -> bool + Sync),
    ) -> Result<Zeroizing<Vec<u8>>, Held>;

    /// Puts `sealed` in the keychain under `account`. Fails where an item is there already: that one keeps its own list of programs
    /// that may read it, whoever put it there.
    fn keep(&self, account: &str, sealed: &[u8]) -> Result<(), String>;

    /// What [`Self::keep`] put there.
    fn kept(&self, account: &str) -> Result<Option<Vec<u8>>, String>;

    /// Deletes the item without reading it, which needs nobody's consent. `Ok` when none is left.
    fn forget(&self, account: &str) -> Result<(), String>;
}
