use std::sync::Mutex;

use super::super::http::Reply;
use super::*;
use crate::envelope::verify;

const SECRET: &str = concat!(
    "0123456789abcdef",
    "0123456789abcdef",
    "0123456789abcdef",
    "0123456789abcdef"
);

/// Answers every request the same and keeps what it was sent.
struct Fixed {
    answer: Result<Reply, String>,
    sent: Mutex<Vec<(String, Value)>>,
}

impl Http for Fixed {
    fn post_json(&self, url: &str, body: &Value) -> Result<Reply, String> {
        self.sent
            .lock()
            .unwrap()
            .push((url.to_owned(), body.clone()));

        self.answer.clone()
    }
}

fn answering(answer: Result<Reply, String>) -> Fixed {
    Fixed {
        answer,
        sent: Mutex::default(),
    }
}

fn reply(status: u16, body: Value) -> Result<Reply, String> {
    Ok(Reply { status, body })
}

#[test]
fn a_request_is_signed_for_this_route_bound_to_its_document_and_never_carries_the_secret() {
    let http = answering(reply(200, json!({ "accepted": true })));
    let client = Client::new(&http, "https://neore.ai", "d1", SECRET);
    let inner = sign_value(SECRET, Domain::Result, &json!({ "status": "completed" }));

    for _ in 0..2 {
        assert_eq!(
            client.send(json!({ "op": "result", "callId": "c1" }), Some(&inner)),
            Answer::Done(json!({ "accepted": true }))
        );
    }

    let sent = http.sent.lock().unwrap();
    let payloads: Vec<Value> = sent
        .iter()
        .map(|(url, body)| {
            assert_eq!(url, "https://neore.ai/hosts/service");
            assert!(!body.to_string().contains(SECRET));

            let payload = body["payload"].as_str().unwrap();
            let signature = body["signature"].as_str().unwrap();

            assert!(verify(SECRET, Domain::Service, payload, signature));
            assert!(!verify(SECRET, Domain::Turn, payload, signature));
            assert_eq!(body["inner"], json!(inner));

            serde_json::from_str(payload).unwrap()
        })
        .collect();

    assert_eq!(payloads[0]["kind"], json!("service"));
    assert_eq!(payloads[0]["deviceId"], json!("d1"));
    assert_eq!(payloads[0]["callId"], json!("c1"));
    assert_eq!(payloads[0]["inner"], json!(inner.signature));
    assert!(payloads[0]["issuedAt"].as_u64().unwrap().abs_diff(now_ms()) < 60_000);
    assert_eq!(payloads[0]["nonce"].as_str().unwrap().len(), 32);
    assert_ne!(payloads[0]["nonce"], payloads[1]["nonce"]);
}

#[test]
fn each_answer_means_one_thing() {
    for (answer, meaning) in [
        (
            reply(401, json!({ "error": "unauthorized", "now": 7 })),
            Answer::Refused { server_now: 7 },
        ),
        // A 401 without the backend's time is some proxy's, which says nothing about the pairing.
        (reply(401, Value::Null), Answer::Unreachable),
        (
            reply(404, json!({ "error": "not_available" })),
            Answer::NotServed,
        ),
        (
            reply(400, json!({ "error": "malformed" })),
            Answer::Malformed,
        ),
        (reply(413, Value::Null), Answer::Malformed),
        (reply(429, Value::Null), Answer::Unreachable),
        (reply(503, Value::Null), Answer::Unreachable),
        (reply(302, Value::Null), Answer::Unreachable),
        (reply(200, Value::Null), Answer::Unreachable),
        (Err("timed out".into()), Answer::Unreachable),
    ] {
        let http = answering(answer);

        assert_eq!(
            Client::new(&http, "https://neore.ai", "d1", SECRET).send(json!({}), None),
            meaning
        );
    }
}

#[test]
fn waits_double_up_to_a_cap_and_differ_between_machines() {
    let cap = Duration::from_secs(60);
    let (mut early, mut late) = (Backoff::default(), Backoff::default());

    for full in [1, 2, 4, 8, 16, 32, 60, 60] {
        let full = Duration::from_secs(full);

        assert_eq!(early.next_with(cap, 0), full / 2);
        assert_eq!(late.next_with(cap, 255), full);
    }

    early.reset();
    assert_eq!(early.next_with(cap, 255), Duration::from_secs(1));
}
