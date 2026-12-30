//! Rules 1 to 6: Claude Code.

use serde_json::json;

use super::*;

#[test]
fn rule_1_an_answer_of_several_lines_counts_once_with_its_most_complete_line() {
    let logs = Logs::new("rule1");

    logs.file(
        "claude/p/s1.jsonl",
        &[
            claude("msg_1", Some("req_1"), 1),
            claude("msg_1", Some("req_1"), 70),
            claude("msg_1", Some("req_1"), 30),
            claude("msg_2", Some("req_2"), 5),
        ],
    );

    let row = logs.row();

    assert_eq!((row.answers, counts(&row)), (2, [20, 0, 0, 0, 75, 0]));
}

#[test]
fn rule_2_without_a_request_a_providers_id_is_enough_within_a_session() {
    let logs = Logs::new("rule2");
    let line = |output, time| at(claude("msg_1", None, output), time);
    let mut lines = vec![
        line(3, "2026-03-02T12:00:00Z"),
        line(9, "2026-03-02T12:00:04Z"),
    ];

    logs.file("claude/p/s1.jsonl", &lines);
    assert_eq!((logs.row().answers, logs.row().tokens.output), (1, 9));

    // The same answer again, this time with its request.
    lines.push(claude("msg_1", Some("req_1"), 9));
    logs.file("claude/p/s1.jsonl", &lines);
    assert_eq!((logs.row().answers, logs.row().tokens.output), (1, 9));

    logs.file(
        "claude/p/s2.jsonl",
        &[with(
            line(4, "2026-03-02T13:00:00Z"),
            json!({ "sessionId": "s2" }),
        )],
    );
    assert_eq!((logs.row().answers, logs.row().tokens.output), (2, 13));
}

#[test]
fn rule_2_an_id_a_gateway_repeats_counts_per_time_and_usage() {
    let logs = Logs::new("rule2-gateway");
    let line = |output, time| at(claude("chat", None, output), time);

    logs.file(
        "claude/p/s1.jsonl",
        &[
            line(3, "2026-03-02T12:00:00Z"),
            line(3, "2026-03-02T12:00:00Z"),
            line(3, "2026-03-02T12:00:01Z"),
            line(4, "2026-03-02T12:00:01Z"),
            // An answer with no id at all goes by the same two.
            with(
                line(5, "2026-03-02T12:00:02Z"),
                json!({ "message": { "id": null } }),
            ),
            with(
                line(5, "2026-03-02T12:00:02Z"),
                json!({ "message": { "id": null } }),
            ),
        ],
    );

    assert_eq!((logs.row().answers, logs.row().tokens.output), (4, 15));
}

#[test]
fn rule_3_a_resumed_or_forked_copy_counts_once_and_belongs_to_its_first_session() {
    let mut logs = Logs::new("rule3");
    let original = claude("msg_1", Some("req_1"), 7);
    let no_request = claude("msg_2", None, 8);
    let resumed = |line: &Value| with(line.clone(), json!({ "sessionId": "s2" }));
    let forked = |line: &Value| {
        with(
            line.clone(),
            json!({ "sessionId": "s3", "forkedFrom": { "sessionId": "s1" } }),
        )
    };

    logs.file("claude/p/s1.jsonl", &[original.clone(), no_request.clone()]);
    logs.file(
        "claude/p/s2.jsonl",
        &[resumed(&original), resumed(&no_request)],
    );
    logs.file(
        "claude/q/s3.jsonl",
        &[
            forked(&original),
            forked(&no_request),
            with(
                claude("msg_3", Some("req_3"), 1),
                json!({ "sessionId": "s3" }),
            ),
        ],
    );

    let row = logs.row();

    assert_eq!((row.answers, row.tokens.output), (3, 16));

    // Neore started the fork: only what the fork itself asked is Neore's.
    logs.neore.insert("s3".into());

    let rows = logs.rows();
    let split: Vec<_> = rows.iter().map(|row| (row.origin, row.answers)).collect();

    assert_eq!(split, [(Origin::Neore, 1), (Origin::Outside, 2)]);
}

#[test]
fn rule_3_a_copy_still_counts_once_when_the_original_is_gone() {
    let logs = Logs::new("rule3-gone");
    let copy = with(
        claude("msg_1", Some("req_1"), 7),
        json!({ "sessionId": "s3", "forkedFrom": { "sessionId": "s1" } }),
    );

    logs.file("claude/p/s3.jsonl", std::slice::from_ref(&copy));
    logs.file(
        "claude/p/s4.jsonl",
        &[with(copy, json!({ "sessionId": "s4" }))],
    );

    assert_eq!(logs.row().answers, 1);
}

#[test]
fn rule_3_a_sub_agents_copy_of_its_parents_line_counts_once_and_its_own_answers_count() {
    let logs = Logs::new("rule3-side");
    let side = |line| with(line, json!({ "isSidechain": true }));

    logs.file(
        "claude/p/s1.jsonl",
        &[
            claude("msg_1", Some("req_1"), 7),
            claude("chat", Some("req_2"), 3),
        ],
    );
    logs.file(
        "claude/p/s1/subagents/agent-1.jsonl",
        &[
            side(claude("msg_1", Some("req_9"), 7)),
            side(claude("chat", Some("req_8"), 3)),
            side(claude("msg_4", Some("req_4"), 20)),
            // A gateway's one id for every answer: another prompt is another answer.
            with(
                side(claude("chat", Some("req_5"), 30)),
                json!({ "message": { "usage": { "input_tokens": 11 } } }),
            ),
        ],
    );

    assert_eq!((logs.row().answers, logs.row().tokens.output), (4, 60));
}

#[test]
fn rule_4_placeholders_errors_and_zeroed_copies_are_no_answers() {
    let logs = Logs::new("rule4");
    let zeroed = json!({ "message": { "usage": {
        "input_tokens": 0, "output_tokens": 0, "cache_creation_input_tokens": 0,
        "cache_creation": { "ephemeral_1h_input_tokens": 900 },
        "iterations": [
            { "type": "message", "input_tokens": 10, "cache_creation": { "ephemeral_1h_input_tokens": 900 } },
            { "type": "advisor_message", "model": "claude-b", "input_tokens": 50, "output_tokens": 5 },
        ],
    } } });

    logs.file(
        "claude/p/s1.jsonl",
        &[
            with(
                claude("a", None, 5),
                json!({ "message": { "model": "<synthetic>" } }),
            ),
            with(
                claude("msg_2", Some("req_2"), 5),
                json!({ "isApiErrorMessage": true }),
            ),
            with(claude("msg_3", Some("req_3"), 5), zeroed),
            json!({ "type": "user", "message": "\"assistant\"", "usage": "assistant" }),
        ],
    );

    assert_eq!(logs.rows(), []);
}

#[test]
fn rule_5_an_advisor_counts_under_its_own_model_and_no_other_iteration_counts() {
    let logs = Logs::new("rule5");
    let usage = json!({ "message": { "usage": { "iterations": [
        { "type": "message", "input_tokens": 6, "output_tokens": 3 },
        { "type": "advisor_message", "model": "claude-b", "input_tokens": 100, "output_tokens": 9 },
        { "type": "message", "input_tokens": 4, "output_tokens": 2 },
    ] } } });

    logs.file(
        "claude/p/s1.jsonl",
        &[
            claude("msg_1", Some("req_1"), 1),
            with(claude("msg_1", Some("req_1"), 5), usage),
        ],
    );

    let rows = logs.rows();
    let found: Vec<_> = rows
        .iter()
        .map(|row| {
            (
                row.model.as_str(),
                row.answers,
                row.tokens.input,
                row.tokens.output,
            )
        })
        .collect();

    assert_eq!(found, [("claude-a", 1, 10, 5), ("claude-b", 1, 100, 9)]);
}

#[test]
fn rule_6_a_cache_write_the_split_does_not_cover_is_kept_five_minutes() {
    let logs = Logs::new("rule6");
    let usage = |id: &str, usage| {
        with(
            claude(id, Some(id), 0),
            json!({ "message": { "usage": usage } }),
        )
    };
    let part = |hour: u64, minutes: u64| {
        json!({ "type": "message", "cache_creation": {
            "ephemeral_1h_input_tokens": hour, "ephemeral_5m_input_tokens": minutes,
        } })
    };

    logs.file(
        "claude/p/s1.jsonl",
        &[
            usage("msg_1", json!({ "cache_creation_input_tokens": 100, "cache_creation": {
                "ephemeral_1h_input_tokens": 60, "ephemeral_5m_input_tokens": 10 } })),
            usage("msg_2", json!({ "cache_creation_input_tokens": 1000 })),
            // The top level has the split of the first iteration only; the iterations together have all of it.
            usage("msg_3", json!({ "cache_creation_input_tokens": 9000, "cache_creation": {
                "ephemeral_1h_input_tokens": 2000 }, "iterations": [part(2000, 0), part(5000, 2000)] })),
            // More than was written.
            usage("msg_4", json!({ "cache_creation_input_tokens": 10000, "cache_creation": {
                "ephemeral_1h_input_tokens": 70000 } })),
        ],
    );

    assert_eq!(
        counts(&logs.row()),
        [40, 0, 40 + 1000 + 2000, 60 + 7000 + 10000, 0, 0]
    );
}

#[test]
fn rule_12_claudes_fast_mode_has_its_own_price() {
    let logs = Logs::new("rule12-claude");
    let fast = json!({ "message": { "usage": { "speed": "fast" } } });

    logs.file(
        "claude/p/s1.jsonl",
        &[
            claude("msg_1", Some("req_1"), 1),
            with(claude("msg_2", Some("req_2"), 1), fast),
        ],
    );

    assert_eq!(logs.row().cost, Some((10 * 10 + 50 + 10 * 20 + 100) * PICO));
}

#[test]
fn an_answer_stays_on_the_day_it_began() {
    let logs = Logs::new("midnight");
    let line = |output, time| at(claude("msg_1", Some("req_1"), output), time);

    logs.file(
        "claude/p/s1.jsonl",
        &[
            line(1, "2026-03-02T23:59:59Z"),
            line(80, "2026-03-03T00:00:05Z"),
        ],
    );

    let row = logs.row();

    assert_eq!((row.day.as_str(), row.tokens.output), ("2026-03-02", 80));
}

#[test]
fn the_check_code_is_the_same_for_the_same_answers_wherever_they_lie() {
    let one = Logs::new("check-one");
    let two = Logs::new("check-two");
    let lines = [
        claude("msg_1", Some("req_1"), 5),
        claude("msg_2", None, 6),
        claude("", None, 7),
    ];
    let mut turned = lines.to_vec();

    turned.reverse();
    one.file("claude/p/s1.jsonl", &lines);
    two.file("claude/elsewhere/s1.jsonl", &turned[..2]);
    two.file("claude/other/s1.jsonl", &turned[1..]);

    assert_eq!(one.row(), two.row());
    assert_eq!(one.row().check.len(), 64);

    two.file(
        "claude/other/s2.jsonl",
        &[claude("msg_3", Some("req_3"), 0)],
    );
    assert_ne!(one.row().check, two.row().check);
}

#[test]
fn the_check_code_says_nothing_of_the_time_of_an_answer_without_a_request() {
    for (name, message) in [("msg_1", "msg_1"), ("chat", "chat"), ("none", "")] {
        let logs = Logs::new(&format!("check-time-{name}"));
        let check = |time| {
            logs.file("claude/p/s1.jsonl", &[at(claude(message, None, 1), time)]);
            logs.row().check
        };

        assert_eq!(
            check("2026-03-02T12:00:00Z"),
            check("2026-03-02T12:00:01Z"),
            "{name}"
        );
    }
}

#[test]
fn many_small_costs_add_up_exactly() {
    let logs = Logs::new("exact");
    let lines: Vec<_> = (0..1_000)
        .map(|n| claude(&format!("msg_{n}"), Some("r"), 3))
        .collect();

    logs.file("claude/p/s1.jsonl", &lines);
    assert_eq!(logs.row().cost, Some(1_000 * (100 + 150) * PICO));
}

#[test]
fn rule_3_a_sub_agents_copy_is_found_in_every_session_its_answer_was_seen_in() {
    let logs = Logs::new("rule3-sessions");
    let in_session = |line, session: &str| with(line, json!({ "sessionId": session }));
    let side = |line| with(line, json!({ "isSidechain": true }));

    // The second session was resumed from the first, and each has a sub-agent that repeats the answer.
    for (session, request) in [("s1", "req_8"), ("s2", "req_9")] {
        logs.file(
            &format!("claude/p/{session}.jsonl"),
            &[in_session(claude("msg_1", Some("req_1"), 7), session)],
        );
        logs.file(
            &format!("claude/p/{session}/subagents/agent-1.jsonl"),
            &[side(in_session(claude("msg_1", Some(request), 7), session))],
        );
    }

    assert_eq!((logs.row().answers, logs.row().tokens.output), (1, 7));
}
