use serde_json::json;

use super::*;
use crate::envelope::{sign_value, Domain};
use crate::headless::vault::tests::scratch;
use crate::test_dir::TestDir;

const SECRET: &str = concat!(
    "0123456789abcdef",
    "0123456789abcdef",
    "0123456789abcdef",
    "0123456789abcdef"
);
const OTHER: &str = concat!(
    "fedcba9876543210",
    "fedcba9876543210",
    "fedcba9876543210",
    "fedcba9876543210"
);
const NOW: u64 = 1_800_000_000_000;

fn call(device: &str, nonce: &str, expires_in: i64) -> Value {
    json!({
        "callId": format!("call-{nonce}"),
        "deviceId": device,
        "expiresAt": (NOW as i64 + expires_in) as u64,
        "input": { "path": "a.txt" },
        "kind": "call",
        "nonce": nonce,
        "taintedBy": [],
        "threadId": "thread-1",
        "threadTitle": "Build",
        "tool": "fs_read",
        "v": 1
    })
}

fn signed(secret: &str, value: &Value) -> Signed {
    sign_value(secret, Domain::Call, value)
}

/// The service and its folder, which is removed when the test drops it.
fn service(label: &str) -> (Service, TestDir) {
    let dir = scratch(&format!("serve-{label}"));

    std::fs::create_dir_all(&*dir).unwrap();

    let service = Service::new("device-1", SECRET, &dir.join("nonces.json"), NOW).unwrap();

    (service, dir)
}

fn refusal(service: &mut Service, call: &Signed) -> String {
    service.judge(call, NOW).unwrap_err()
}

#[test]
fn accepts_a_call_signed_for_this_device() {
    let (mut service, _dir) = service("accept");
    let mut tainted = call("device-1", "n2", 60_000);

    tainted["taintedBy"] = json!(["web"]);

    assert_eq!(
        service.judge(&signed(SECRET, &call("device-1", "n1", 60_000)), NOW),
        Ok(Accepted {
            call_id: "call-n1".into(),
            chat: Some("thread-1".into()),
            expires_at: NOW + 60_000,
            input: json!({ "path": "a.txt" }),
            tainted: false,
            tool: "fs_read".into(),
        })
    );
    assert!(
        service
            .judge(&signed(SECRET, &tainted), NOW)
            .unwrap()
            .tainted
    );
}

#[test]
fn refuses_a_call_signed_with_another_secret() {
    let (mut service, _dir) = service("foreign-secret");

    assert_eq!(
        refusal(
            &mut service,
            &signed(OTHER, &call("device-1", "n1", 60_000))
        ),
        "the request is not signed for this device"
    );
}

#[test]
fn refuses_a_call_the_backend_signed_for_another_device() {
    // Same secret (a mistake or a copy), but the payload names a different device.
    let (mut service, _dir) = service("foreign-device");

    assert_eq!(
        refusal(
            &mut service,
            &signed(SECRET, &call("device-2", "n1", 60_000))
        ),
        "the request is not for this device"
    );
}

#[test]
fn refuses_a_result_or_manifest_replayed_as_a_call() {
    let (mut service, _dir) = service("domain");
    let value = call("device-1", "n1", 60_000);

    for domain in [Domain::Result, Domain::Manifest, Domain::Service] {
        refusal(&mut service, &sign_value(SECRET, domain, &value));
    }
}

#[test]
fn refuses_a_replay_an_expired_call_and_a_tampered_payload() {
    let (mut service, _dir) = service("replay");
    let first = signed(SECRET, &call("device-1", "n1", 60_000));
    let tampered = Signed {
        payload: first.payload.replace("fs_read", "shell_run"),
        signature: first.signature.clone(),
    };

    assert!(service.judge(&first, NOW).is_ok());
    assert!(refusal(&mut service, &first).contains("already used"));
    assert_eq!(
        refusal(&mut service, &signed(SECRET, &call("device-1", "n2", -1))),
        "the request has expired"
    );
    assert_eq!(
        refusal(&mut service, &tampered),
        "the request is not signed for this device"
    );
}

#[test]
fn a_used_nonce_stays_used_after_a_restart() {
    let dir = scratch("serve-restart");

    std::fs::create_dir_all(&*dir).unwrap();

    let file = dir.join("nonces.json");
    let accepted = signed(SECRET, &call("device-1", "n1", 60_000));
    let mut first = Service::new("device-1", SECRET, &file, NOW).unwrap();

    assert!(first.judge(&accepted, NOW).is_ok());

    let mut restarted = Service::new("device-1", SECRET, &file, NOW).unwrap();

    refusal(&mut restarted, &accepted);
}

#[test]
fn a_damaged_nonce_history_stops_the_run_instead_of_forgetting_it() {
    let dir = scratch("serve-damaged");

    std::fs::create_dir_all(&*dir).unwrap();

    let file = dir.join("nonces.json");

    std::fs::write(&file, "{ not json").unwrap();

    let error = Service::new("device-1", SECRET, &file, NOW)
        .err()
        .expect("a damaged history must not be taken for an empty one");

    assert!(error.contains("is damaged"), "{error}");

    // A directory where the file should be is unreadable, which is not "no history" either.
    std::fs::remove_file(&file).unwrap();
    std::fs::create_dir(&file).unwrap();

    assert!(Service::new("device-1", SECRET, &file, NOW).is_err());
    // Absent is a first start.
    assert!(Service::new("device-1", SECRET, &dir.join("none.json"), NOW).is_ok());
}

#[cfg(unix)]
#[test]
fn a_lock_taken_before_any_pairing_leaves_a_folder_the_vault_accepts() {
    use std::os::unix::fs::PermissionsExt;

    use super::super::vault::tests::FakeKeychain;
    use super::super::vault::{NewPairing, Storage, Vault};

    let root = scratch("serve-lock-first");
    let dir = root.join("nested");
    let lock = RunLock::acquire(&dir).unwrap();

    assert_eq!(
        std::fs::metadata(&dir).unwrap().permissions().mode() & 0o077,
        0
    );

    let keychain = FakeKeychain::default();
    let vault = Vault::new(dir, &keychain);

    assert_eq!(vault.load().unwrap(), None);
    vault
        .save(
            &NewPairing {
                account: "",
                backend: "https://neore.ai",
                device_id: "d",
                name: "n",
                secret: "s",
            },
            Storage::Keychain,
        )
        .unwrap();

    drop(lock);
}

#[test]
fn a_second_run_on_the_same_pairing_is_refused_until_the_first_ends() {
    let dir = scratch("serve-lock");
    let first = RunLock::acquire(&dir).unwrap();

    assert!(RunLock::acquire(&dir)
        .err()
        .unwrap()
        .contains("another neore-host command"));

    drop(first);

    assert!(RunLock::acquire(&dir).is_ok());
}
