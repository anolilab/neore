//! Touch ID and the Secure Enclave of a Mac for `device_core::touch_id`, through `touch_id.swift` (CryptoKit has no C interface).

use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::Duration;

use device_core::touch_id::{Held, Readiness, Sensor, Zeroizing};

const DONE: i32 = 0;
const CANCELLED: i32 = 1;
const LOCKED_OUT: i32 = 2;
const NOT_NOW: i32 = 3;
const NO_FINGERS: i32 = 4;
const MISSING: i32 = 5;

/// Room for what stands for the fingerprints, and for a sealed password: the wrapped key is some 400 bytes.
const FINGERS_ROOM: usize = 256;
const SEALED_ROOM: usize = 8192;
/// How often it is looked at whether anything still waits for the finger.
const WAITING_CHECK: Duration = Duration::from_millis(100);

const LOCKED: &str =
    "Touch ID is locked after too many tries. Unlock this Mac with its password to use it again.";
const RESTS: &str = "Touch ID cannot be used at the moment, for example because the lid is closed.";

extern "C" {
    fn neore_touch_id_readiness(out: *mut u8, room: usize, length: *mut usize) -> i32;
    fn neore_touch_id_seal(
        secret: *const u8,
        secret_length: usize,
        context: *const u8,
        context_length: usize,
        out: *mut u8,
        room: usize,
        length: *mut usize,
    ) -> i32;
    fn neore_touch_id_question() -> *mut c_void;
    fn neore_touch_id_cancel(question: *const c_void);
    fn neore_touch_id_free(question: *const c_void);
    fn neore_touch_id_open(
        question: *const c_void,
        sealed: *const u8,
        sealed_length: usize,
        context: *const u8,
        context_length: usize,
        reason: *const u8,
        reason_length: usize,
        out: *mut u8,
        room: usize,
        length: *mut usize,
    ) -> i32;
}

/// One question for a finger. An `LAContext` may be invalidated while another thread waits on it.
struct Question(*mut c_void);

// SAFETY: the only call made from another thread is `cancel`, which `LAContext.invalidate` allows from any.
unsafe impl Sync for Question {}

impl Question {
    fn cancel(&self) {
        // SAFETY: the pointer is live until `drop`.
        unsafe { neore_touch_id_cancel(self.0) }
    }
}

impl Drop for Question {
    fn drop(&mut self) {
        // SAFETY: made by `neore_touch_id_question`, and given back once.
        unsafe { neore_touch_id_free(self.0) }
    }
}

pub struct TouchId;

impl Sensor for TouchId {
    fn readiness(&self) -> Readiness {
        let mut fingers = vec![0u8; FINGERS_ROOM];
        let mut length = 0;
        // SAFETY: a buffer of the size given, and a live integer.
        let code = unsafe {
            neore_touch_id_readiness(fingers.as_mut_ptr(), fingers.len(), &raw mut length)
        };

        fingers.truncate(length);

        match code {
            DONE => Readiness::Ready { fingers },
            LOCKED_OUT => Readiness::NotNow(LOCKED.into()),
            NO_FINGERS => Readiness::NoFingers,
            MISSING => Readiness::Missing("This Mac has no Touch ID.".into()),
            _ => Readiness::NotNow(RESTS.into()),
        }
    }

    fn seal(&self, secret: &[u8], context: &[u8]) -> Result<Vec<u8>, String> {
        let mut sealed = vec![0u8; SEALED_ROOM];
        let mut length = 0;
        // SAFETY: every pointer is to a live buffer of the size given with it.
        let code = unsafe {
            neore_touch_id_seal(
                secret.as_ptr(),
                secret.len(),
                context.as_ptr(),
                context.len(),
                sealed.as_mut_ptr(),
                sealed.len(),
                &raw mut length,
            )
        };

        if code != DONE {
            return Err("the Secure Enclave of this Mac did not make a key for it".into());
        }

        sealed.truncate(length);

        Ok(sealed)
    }

    fn open(
        &self,
        sealed: &[u8],
        context: &[u8],
        reason: &str,
        waiting: &(dyn Fn() -> bool + Sync),
    ) -> Result<Zeroizing<Vec<u8>>, Held> {
        // SAFETY: takes nothing, and answers with a live object.
        let question = Question(unsafe { neore_touch_id_question() });
        let mut secret = Zeroizing::new(vec![0u8; sealed.len()]);
        let mut length = 0;
        let (answered, withdrawn) = (AtomicBool::new(false), AtomicBool::new(false));

        let code = thread::scope(|scope| {
            scope.spawn(|| {
                while !answered.load(Ordering::SeqCst) {
                    if !waiting() {
                        withdrawn.store(true, Ordering::SeqCst);
                        question.cancel();

                        return;
                    }

                    thread::park_timeout(WAITING_CHECK);
                }
            });

            // SAFETY: every pointer is to a live buffer of the size given with it, and `question` outlives the call.
            let code = unsafe {
                neore_touch_id_open(
                    question.0,
                    sealed.as_ptr(),
                    sealed.len(),
                    context.as_ptr(),
                    context.len(),
                    reason.as_ptr(),
                    reason.len(),
                    secret.as_mut_ptr(),
                    secret.len(),
                    &raw mut length,
                )
            };

            answered.store(true, Ordering::SeqCst);

            code
        });

        if withdrawn.load(Ordering::SeqCst) {
            return Err(Held::Cancelled);
        }

        match code {
            DONE => {
                secret.truncate(length);

                Ok(secret)
            }
            CANCELLED => Err(Held::Cancelled),
            LOCKED_OUT => Err(Held::NotNow(LOCKED.into())),
            NOT_NOW => Err(Held::NotNow("Touch ID did not take the finger.".into())),
            NO_FINGERS | MISSING => Err(Held::NotNow(RESTS.into())),
            _ => Err(Held::Unusable),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::process::Command;

    use super::*;

    /// The encryption itself, with a key of the real Secure Enclave that wants no finger: the same Swift, and a `main` of its own.
    #[test]
    fn seals_and_opens_with_the_secure_enclave_and_only_under_the_same_context() {
        if matches!(TouchId.readiness(), Readiness::Missing(_)) {
            eprintln!("skipping: this Mac has no Secure Enclave with Touch ID");
            return;
        }

        let source = concat!(env!("CARGO_MANIFEST_DIR"), "/src/touch_id.swift");
        let test = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/touch-id/main.swift");
        let program =
            std::env::temp_dir().join(format!("neore-touch-id-test-{}", std::process::id()));
        let built = Command::new("xcrun")
            .args(["swiftc", source, test, "-o"])
            .arg(&program)
            .output()
            .unwrap();

        assert!(
            built.status.success(),
            "{}",
            String::from_utf8_lossy(&built.stderr)
        );

        let ran = Command::new(&program).output();
        let _ = std::fs::remove_file(&program);
        let ran = ran.unwrap();

        assert!(
            ran.status.success(),
            "{}",
            String::from_utf8_lossy(&ran.stderr)
        );
    }

    /// Told apart before anybody is asked, so nothing comes up on the screen.
    #[test]
    fn a_record_that_is_none_is_unusable() {
        for record in [&b""[..], b"abc", &[0xFF; 300], &[0; 300]] {
            assert_eq!(
                TouchId.open(record, b"context", "test", &|| true),
                Err(Held::Unusable)
            );
        }
    }

    #[test]
    fn a_password_can_be_sealed_exactly_when_a_finger_is_set_up() {
        let sealed = TouchId.seal(b"secret", b"context");

        match TouchId.readiness() {
            Readiness::Ready { fingers } => {
                assert!(!fingers.is_empty());
                assert!(!sealed.unwrap().windows(6).any(|window| window == b"secret"));
            }
            Readiness::NoFingers | Readiness::Missing(_) => assert!(sealed.is_err()),
            Readiness::NotNow(_) => {}
        }
    }
}
