//! The signed report of this computer's load warnings. It carries three booleans and nothing measured: no number,
//! path or process name can leave through it, because the payload is built here from those booleans alone.

use super::*;

impl DeviceState {
    /// Signs the warnings the shell judged, for the backend to take with a heartbeat. Refuses on an unpaired computer.
    pub fn sign_load_report(
        &self,
        low_memory: bool,
        low_disk: bool,
        high_cpu: bool,
    ) -> Result<Signed, String> {
        let pairing = usable_pairing(&self.settings())?;

        Ok(envelope::sign_value(
            &pairing.secret,
            Domain::Load,
            &json!({
                "v": 1, "kind": "load", "deviceId": pairing.device_id, "issuedAt": now_ms(),
                "lowMemory": low_memory, "lowDisk": low_disk, "highCpu": high_cpu,
            }),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::tests::paired_state_as;
    use crate::test_dir::TestDir;

    #[test]
    fn a_load_report_holds_three_booleans_and_is_signed_under_its_own_domain() {
        let (state, _dir, _events) = paired_state_as("load-report", "dev-load-report");
        let signed = state.sign_load_report(true, false, true).unwrap();
        let mut payload: Value = serde_json::from_str(&signed.payload).unwrap();
        let secret = usable_pairing(&state.settings()).unwrap().secret;

        assert_eq!(
            signed.signature,
            envelope::sign(&secret, Domain::Load, &signed.payload)
        );
        assert!(payload
            .as_object_mut()
            .unwrap()
            .remove("issuedAt")
            .unwrap()
            .is_u64());
        assert_eq!(
            payload,
            json!({ "v": 1, "kind": "load", "deviceId": "dev-load-report", "lowMemory": true, "lowDisk": false, "highCpu": true })
        );
    }

    #[test]
    fn an_unpaired_computer_signs_no_load_report() {
        let dir = TestDir::at("device-load-unpaired");
        std::fs::create_dir_all(&dir).unwrap();
        let state = DeviceState::new(&dir, Box::new(|_| {}));

        assert!(state.sign_load_report(true, true, true).is_err());
    }
}
