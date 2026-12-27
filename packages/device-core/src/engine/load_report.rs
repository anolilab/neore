//! The signed report of this computer's load warnings. It carries three booleans and, beside a raised memory or processor
//! warning, the coding agent session that uses the most of it: its session id, the name the person gave the agent and one
//! number. No path, command line or process name can leave through it, because the payload is built here from those
//! fields alone.

use super::*;

/// The backend takes at most 512 characters, so both agents at their longest must fit beside the rest.
const MAX_AGENT_NAME_UNITS: usize = 32;
/// The longest id the backend gives a session is `web-switch-` or `web-reopen-` and a SHA-256.
const MAX_SESSION_ID_LEN: usize = 80;

/// The coding agent session that uses the most of one thing the computer is short of.
#[derive(Debug, Clone)]
pub struct LoadAgent {
    pub session_id: String,
    pub agent: String,
    /// Memory in MiB, or the share of all processor cores in percent.
    pub amount: u32,
}

/// `None` for a session id of another shape or a name with nothing to show: the warning then stays general.
fn entry(agent: &LoadAgent, unit: &str) -> Option<Value> {
    let id = &agent.session_id;

    if id.is_empty()
        || id.len() > MAX_SESSION_ID_LEN
        || !id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    {
        return None;
    }

    let mut units = 0;
    let name: String = agent
        .agent
        .chars()
        // Quotes and backslashes take two characters in the payload, which would break the size bound above.
        .filter(|character| !character.is_control() && !matches!(character, '"' | '\\'))
        .take_while(|character| {
            units += character.len_utf16();
            units <= MAX_AGENT_NAME_UNITS
        })
        .collect();
    let name = name.trim();

    if name.is_empty() {
        return None;
    }

    let mut value = json!({ "sessionId": id, "agent": name });
    value[unit] = json!(agent.amount);

    Some(value)
}

impl DeviceState {
    /// Signs the warnings the shell judged, for the backend to take with a heartbeat. An agent is named only beside the
    /// warning it belongs to. Refuses on an unpaired computer.
    pub fn sign_load_report(
        &self,
        low_memory: bool,
        low_disk: bool,
        high_cpu: bool,
        memory_agent: Option<LoadAgent>,
        cpu_agent: Option<LoadAgent>,
    ) -> Result<Signed, String> {
        let pairing = usable_pairing(&self.settings())?;
        let mut payload = json!({
            "v": 1, "kind": "load", "deviceId": pairing.device_id, "issuedAt": now_ms(),
            "lowMemory": low_memory, "lowDisk": low_disk, "highCpu": high_cpu,
        });

        if let Some(named) = memory_agent
            .filter(|_| low_memory)
            .and_then(|agent| entry(&agent, "mib"))
        {
            payload["memoryAgent"] = named;
        }

        if let Some(named) = cpu_agent
            .filter(|_| high_cpu)
            .and_then(|agent| entry(&agent, "percent"))
        {
            payload["cpuAgent"] = named;
        }

        Ok(envelope::sign_value(
            &pairing.secret,
            Domain::Load,
            &payload,
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::tests::paired_state_as;
    use crate::test_dir::TestDir;

    fn agent(session_id: &str, name: &str, amount: u32) -> LoadAgent {
        LoadAgent {
            session_id: session_id.into(),
            agent: name.into(),
            amount,
        }
    }

    #[test]
    fn a_load_report_holds_three_booleans_and_is_signed_under_its_own_domain() {
        let (state, _dir, _events) = paired_state_as("load-report", "dev-load-report");
        let signed = state
            .sign_load_report(true, false, true, None, None)
            .unwrap();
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
    fn an_agent_is_named_only_beside_its_own_warning() {
        let (state, _dir, _events) = paired_state_as("load-agent", "dev-load-agent");
        let payload = |low_memory, high_cpu| -> Value {
            let signed = state
                .sign_load_report(
                    low_memory,
                    false,
                    high_cpu,
                    Some(agent("web-1", "Claude Code", 6349)),
                    Some(agent("web-2", "Codex", 62)),
                )
                .unwrap();

            serde_json::from_str(&signed.payload).unwrap()
        };

        assert_eq!(
            payload(true, false)["memoryAgent"],
            json!({ "sessionId": "web-1", "agent": "Claude Code", "mib": 6349 })
        );
        assert!(payload(true, false).get("cpuAgent").is_none());
        assert_eq!(
            payload(false, true)["cpuAgent"],
            json!({ "sessionId": "web-2", "agent": "Codex", "percent": 62 })
        );
        assert!(payload(false, true).get("memoryAgent").is_none());
    }

    #[test]
    fn a_name_is_cleaned_and_cut_and_an_odd_session_id_names_nobody() {
        assert_eq!(
            entry(&agent("a", &format!(" x\n{}", "é".repeat(80)), 1), "mib").unwrap()["agent"],
            json!(format!("x{}", "é".repeat(30)))
        );
        assert!(entry(&agent("../etc", "Codex", 1), "mib").is_none());
        assert!(entry(&agent(&"a".repeat(81), "Codex", 1), "mib").is_none());
        assert!(entry(&agent("a", "\n\t", 1), "mib").is_none());
    }

    #[test]
    fn the_longest_report_fits_the_backend_limit() {
        let (state, _dir, _events) = paired_state_as("load-longest", &"d".repeat(40));
        let longest = agent(&"a".repeat(80), &"é".repeat(80), u32::MAX);
        let signed = state
            .sign_load_report(true, true, true, Some(longest.clone()), Some(longest))
            .unwrap();

        assert!(signed.payload.encode_utf16().count() <= 512);
    }

    #[test]
    fn an_unpaired_computer_signs_no_load_report() {
        let dir = TestDir::at("device-load-unpaired");
        std::fs::create_dir_all(&dir).unwrap();
        let state = DeviceState::new(&dir, Box::new(|_| {}));

        assert!(state
            .sign_load_report(true, true, true, None, None)
            .is_err());
    }
}
