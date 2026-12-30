//! Rules 7 to 12: Codex.

use serde_json::{json, Value};

use super::*;

fn tier(tier: Value) -> Value {
    codex(
        "event_msg",
        json!({ "type": "thread_settings_applied", "thread_settings": { "service_tier": tier } }),
    )
}

#[test]
fn rule_7_a_repeated_event_adds_nothing() {
    let logs = Logs::new("rule7");

    logs.file(
        "sessions/2026/03/02/rollout-x1.jsonl",
        &[
            meta("x1"),
            turn("gpt-a"),
            codex("event_msg", json!({ "type": "token_count", "info": null })),
            count(used(100, 10), used(100, 10)),
            count(used(100, 10), used(100, 10)),
            count(used(150, 20), used(250, 30)),
        ],
    );

    assert_eq!(
        (logs.row().answers, counts(&logs.row())),
        (2, [250, 0, 0, 0, 30, 0])
    );
}

#[test]
fn rule_7_with_only_totals_a_request_is_the_difference_and_a_lower_total_starts_anew() {
    let logs = Logs::new("rule7-totals");

    logs.file(
        "sessions/rollout-x1.jsonl",
        &[
            meta("x1"),
            turn("gpt-a"),
            count(Value::Null, used(100, 10)),
            count(Value::Null, used(250, 30)),
            count(Value::Null, used(40, 4)),
            count(Value::Null, used(50, 6)),
        ],
    );

    assert_eq!(
        (logs.row().answers, counts(&logs.row())),
        (4, [300, 0, 0, 0, 36, 0])
    );
}

#[test]
fn rule_8_cached_and_written_tokens_are_part_of_the_input_and_thinking_of_the_output() {
    let logs = Logs::new("rule8");
    let usage = json!({ "input_tokens": 900, "cached_input_tokens": 600, "cache_write_input_tokens": 200,
        "output_tokens": 50, "reasoning_output_tokens": 30 });

    logs.file(
        "sessions/rollout-x1.jsonl",
        &[meta("x1"), turn("gpt-a"), count(usage.clone(), usage)],
    );

    let row = logs.row();

    assert_eq!(counts(&row), [100, 600, 200, 0, 50, 30]);
    // 0.4 dollars per million for the cached ones; a write has no price of its own.
    assert_eq!(
        row.cost,
        Some((300 * 4 + 50 * 16) * PICO + 600 * PICO * 4 / 10)
    );
}

#[test]
fn rule_9_the_model_is_the_latest_turns_and_an_unknown_one_has_no_cost() {
    let logs = Logs::new("rule9");

    logs.file(
        "sessions/rollout-x1.jsonl",
        &[
            meta("x1"),
            count(used(1, 1), used(1, 1)),
            turn("gpt-a"),
            count(used(10, 1), used(11, 2)),
            turn("gpt-new"),
            count(used(100, 1), used(111, 3)),
        ],
    );

    let rows = logs.rows();
    let found: Vec<_> = rows
        .iter()
        .map(|row| (row.model.as_str(), row.tokens.input, row.cost.is_some()))
        .collect();

    assert_eq!(
        found,
        [
            ("gpt-a", 10, true),
            ("other", 100, false),
            ("unknown", 1, false)
        ]
    );
}

/// A parent with three requests.
fn parent() -> Vec<Value> {
    vec![
        meta("aaaa-parent"),
        turn("gpt-a"),
        count(used(100, 1), used(100, 1)),
        count(used(200, 2), used(300, 3)),
        count(used(300, 3), used(600, 6)),
    ]
}

/// `lines` as a session made from them writes them: with the time it was made.
fn replayed(lines: &[Value]) -> impl Iterator<Item = Value> + '_ {
    lines
        .iter()
        .map(|line| at(line.clone(), "2026-03-02T18:00:00Z"))
}

#[test]
fn rule_10_what_a_fork_repeats_of_its_parent_is_the_parents() {
    let logs = Logs::new("rule10");
    let parent = parent();
    let own = [count(used(1000, 10), used(1300, 13))];
    // From the middle of the parent, whose first two requests it repeats.
    let child = [fork("bbbb-child", "aaaa-parent")]
        .into_iter()
        .chain(replayed(&parent[..4]))
        .chain(own.clone());
    // A sub-agent of a sub-agent repeats both.
    let spawned = spawned("cccc-spawned", "bbbb-child");
    let child: Vec<Value> = child.collect();
    let grandchild: Vec<Value> = [spawned]
        .into_iter()
        .chain(replayed(&child))
        .chain([count(used(5000, 50), used(6300, 63))])
        .collect();

    logs.file("sessions/rollout-aaaa-parent.jsonl", &parent);
    logs.file("sessions/rollout-bbbb-child.jsonl", &child);
    logs.file("sessions/rollout-cccc-spawned.jsonl", &grandchild);

    assert_eq!(
        (logs.row().answers, counts(&logs.row())),
        (5, [6600, 0, 0, 0, 66, 0])
    );
}

/// The first line of a session an agent started.
fn spawned(id: &str, parent: &str) -> Value {
    codex(
        "session_meta",
        json!({ "id": id, "source": { "subagent": { "thread_spawn": { "parent_thread_id": parent } } } }),
    )
}

/// A line that names the session it was written for.
fn settings(thread: &str) -> Value {
    codex(
        "event_msg",
        json!({ "type": "thread_settings_applied", "thread_id": thread, "thread_settings": {} }),
    )
}

/// The record of a request by the id of its response.
fn record(response: &str, usage: Value) -> Value {
    codex(
        "token_usage_record",
        json!({ "response_id": response, "usage": usage }),
    )
}

fn compacted(response: &str) -> Value {
    codex("compacted", json!({ "compaction_response_id": response }))
}

#[test]
fn rule_10_a_fork_whose_parent_is_gone_counts_only_what_no_line_proves_copied() {
    let logs = Logs::new("rule10-gone");
    let child = |settings: &dyn Fn(&str) -> Option<Value>| -> Vec<Value> {
        [
            Some(fork("bbbb-child", "aaaa-parent")),
            Some(turn("gpt-a")),
            settings("aaaa-parent"),
        ]
        .into_iter()
        .chain([
            Some(count(used(100, 1), used(100, 1))),
            settings("bbbb-child"),
        ])
        .chain([Some(count(used(7, 7), used(107, 8)))])
        .flatten()
        .collect()
    };

    logs.file(
        "sessions/rollout-bbbb-child.jsonl",
        &child(&|thread| Some(settings(thread))),
    );
    assert_eq!(counts(&logs.row()), [7, 0, 0, 0, 7, 0]);

    // Nothing says whose the first request was: it is counted, and that is said.
    logs.file("sessions/rollout-bbbb-child.jsonl", &child(&|_| None));

    let usage = logs.read();

    assert_eq!(usage.forks_without_parent, 1);
    assert_eq!(counts(&usage.rows[0]), [107, 0, 0, 0, 8, 0]);
}

#[test]
fn rule_10_an_archived_copy_of_a_session_counts_once() {
    let logs = Logs::new("rule10-archived");
    let mut parent = parent();

    logs.file("archived_sessions/rollout-aaaa-parent.jsonl", &parent);
    parent.push(count(used(400, 4), used(1000, 10)));
    logs.file("sessions/2026/03/02/rollout-aaaa-parent.jsonl", &parent);

    assert_eq!(
        (logs.row().answers, counts(&logs.row())),
        (4, [1000, 0, 0, 0, 10, 0])
    );
}

#[test]
fn rule_11_an_automatic_compaction_counts_once() {
    let start = [meta("x1"), turn("gpt-a"), count(used(10, 1), used(10, 1))];
    let total = |name: &str, lines: &[Value]| {
        let logs = Logs::new(&format!("rule11-{name}"));

        logs.file("sessions/rollout-x1.jsonl", &[&start, lines].concat());
        (logs.row().answers, logs.row().tokens.input)
    };
    let next = count(used(20, 1), used(30, 2));

    // No event tells of it, in either order of its two lines.
    let far = [record("r1", used(500, 5)), compacted("r1"), next.clone()];

    assert_eq!(total("far", &far), (3, 530));
    assert_eq!(
        total("far-late", &[compacted("r1"), record("r1", used(500, 5))]),
        (2, 510)
    );

    // An event tells of it, so its record is the same request.
    let event = count(used(500, 5), used(510, 6));

    assert_eq!(
        total(
            "near",
            &[record("r1", used(500, 5)), event, compacted("r1")]
        ),
        (2, 510)
    );

    // The record of any other request says nothing new.
    assert_eq!(total("other", &[record("r2", used(20, 1)), next]), (2, 30));
    assert_eq!(total("alone", &[record("r3", used(77, 7))]), (1, 10));
}

#[test]
fn rule_12_the_speed_picks_the_price() {
    let logs = Logs::new("rule12");
    let million = |n: u64| count(used(500, 0), used(500 * n, 0));

    logs.file(
        "sessions/rollout-x1.jsonl",
        &[
            meta("x1"),
            turn("gpt-a"),
            million(1), // standard: 4
            tier(json!("priority")),
            million(2), // fast: 10
            // Without the key the speed stays.
            codex(
                "event_msg",
                json!({ "type": "thread_settings_applied", "thread_settings": {} }),
            ),
            million(3), // fast: 10
            tier(json!("flex")),
            million(4), // flex: 2
            tier(json!("ultrafast")),
            million(5), // ultrafast: 40
            tier(json!("something new")),
            million(6), // standard: 4
        ],
    );

    assert_eq!(
        logs.row().cost,
        Some(500 * (4 + 10 + 10 + 2 + 40 + 4) * PICO)
    );
}

#[test]
fn rule_10_a_compaction_a_fork_repeats_is_the_parents() {
    let mut logs = Logs::new("rule10-compaction");
    let parent = [
        meta("aaaa-parent"),
        turn("gpt-a"),
        count(used(100, 1), used(100, 1)),
        record("r1", used(500, 5)),
        compacted("r1"),
    ];
    let child = [fork("bbbb-child", "aaaa-parent")]
        .into_iter()
        .chain(replayed(&parent))
        .chain([count(used(7, 7), used(107, 8))]);

    logs.neore.insert("bbbb-child".into());
    logs.file("sessions/rollout-aaaa-parent.jsonl", &parent);
    logs.file(
        "sessions/rollout-bbbb-child.jsonl",
        &child.collect::<Vec<_>>(),
    );

    let found: Vec<_> = logs
        .rows()
        .iter()
        .map(|row| (row.origin, row.answers, row.tokens.input))
        .collect();

    assert_eq!(found, [(Origin::Neore, 1, 7), (Origin::Outside, 2, 600)]);
}

#[test]
fn rule_10_a_compaction_a_line_proves_copied_is_not_the_forks_without_its_parent_either() {
    let logs = Logs::new("rule10-compaction-gone");
    let start = [fork("bbbb-child", "aaaa-parent"), turn("gpt-a")];
    let own = [settings("bbbb-child"), count(used(7, 7), used(107, 8))];
    let between = [
        settings("aaaa-parent"),
        record("r1", used(500, 5)),
        compacted("r1"),
    ];

    logs.file(
        "sessions/rollout-bbbb-child.jsonl",
        &[&start[..], &between, &own].concat(),
    );
    assert_eq!(counts(&logs.row()), [7, 0, 0, 0, 7, 0]);

    // The record names the parent itself, and the fork asked nothing yet.
    let named = with(
        record("r1", used(500, 5)),
        json!({ "payload": { "thread_id": "aaaa-parent" } }),
    );

    logs.file(
        "sessions/rollout-bbbb-child.jsonl",
        &[&start[..], &[named, compacted("r1")]].concat(),
    );
    assert_eq!(logs.rows(), []);
}

#[test]
fn rule_10_a_parent_older_than_the_days_is_read_for_what_a_fork_repeats() {
    let mut logs = Logs::new("rule10-old");
    // Made from a session that is gone, which matters to no row: what it repeats is as old as itself.
    let parent: Vec<Value> = [fork("aaaa-parent", "gone")]
        .into_iter()
        .chain(parent().split_off(1))
        .map(|line| at(line, "2026-02-01T12:00:00Z"))
        .collect();
    let child: Vec<Value> = [fork("bbbb-child", "aaaa-parent")]
        .into_iter()
        .chain(replayed(&parent))
        .chain([count(used(1000, 10), used(1600, 16))])
        .collect();

    logs.old.push("aaaa-parent");
    logs.file("sessions/rollout-1-aaaa-parent.jsonl", &parent);
    logs.file("sessions/rollout-2-bbbb-child.jsonl", &child);

    // `row` also says that no parent is missing.
    assert_eq!(counts(&logs.row()), [1000, 0, 0, 0, 10, 0]);
}

#[test]
fn a_fork_is_reported_only_when_a_day_asked_for_may_be_too_high() {
    let mut logs = Logs::new("fork-days");

    logs.file(
        "sessions/rollout-bbbb-child.jsonl",
        &[
            fork("bbbb-child", "gone"),
            turn("gpt-a"),
            at(count(used(100, 1), used(100, 1)), "2026-02-01T12:00:00Z"),
            settings("bbbb-child"),
            count(used(7, 7), used(107, 8)),
        ],
    );
    assert_eq!(counts(&logs.row()), [7, 0, 0, 0, 7, 0]);

    logs.days
        .insert(0, day("2026-02-01", MONDAY - 29 * DAY, MONDAY));
    assert_eq!(logs.read().forks_without_parent, 1);
}

#[test]
fn the_check_code_of_a_request_holds_its_session_and_not_its_time() {
    let check = |computer: &str, session: &str, time| {
        let logs = Logs::new(&format!("codex-check-{computer}"));

        logs.file(
            &format!("{computer}/rollout-{session}.jsonl"),
            &[
                meta(session),
                turn("gpt-a"),
                at(count(used(1, 1), used(1, 1)), time),
            ],
        );
        logs.row().check
    };
    let noon = "2026-03-02T12:00:00Z";
    let one = check("sessions", "x1", noon);

    assert_eq!(one, check("sessions", "x1", "2026-03-02T12:00:01Z"));
    assert_eq!(one, check("archived_sessions", "x1", noon));
    assert_ne!(one, check("sessions", "x2", noon));
}

/// The origin of the one row that `files` give, each a session with one request, when Neore started `aaaa-root`. The files in `old`
/// are older than the days.
fn origin_of(name: &str, files: &[(&str, Value)], old: &[&'static str]) -> Origin {
    let mut logs = Logs::new(name);

    logs.neore.insert("aaaa-root".into());
    logs.old.extend(old);

    for (place, (session, first)) in files.iter().enumerate() {
        let used = used(10 + place as u64, 1);
        let time = if old.contains(session) {
            "2026-02-01T12:00:00Z"
        } else {
            "2026-03-02T12:00:00Z"
        };

        logs.file(
            &format!("sessions/rollout-{session}.jsonl"),
            &[
                first.clone(),
                turn("gpt-a"),
                settings(session),
                at(count(used.clone(), used), time),
            ],
        );
    }

    logs.row().origin
}

#[test]
fn a_sub_agent_of_a_neore_session_is_neores_at_any_depth() {
    let files = [
        ("dddd-three", spawned("dddd-three", "cccc-two")),
        ("cccc-two", spawned("cccc-two", "bbbb-one")),
        ("bbbb-one", spawned("bbbb-one", "aaaa-root")),
    ];

    assert_eq!(origin_of("spawn-deep", &files, &[]), Origin::Neore);
    assert_eq!(
        origin_of("spawn-old", &files, &["bbbb-one", "cccc-two"]),
        Origin::Neore
    );
}

#[test]
fn a_sub_agent_of_a_neore_session_is_neores_without_the_log_of_its_parent() {
    let files = [("bbbb-one", spawned("bbbb-one", "aaaa-root"))];

    assert_eq!(origin_of("spawn-gone", &files, &[]), Origin::Neore);
}

#[test]
fn a_persons_fork_of_a_neore_session_is_outside_and_so_are_its_sub_agents() {
    let forked = ("bbbb-fork", fork("bbbb-fork", "aaaa-root"));
    let its_agent = ("cccc-agent", spawned("cccc-agent", "bbbb-fork"));

    assert_eq!(
        origin_of("fork-person", &[forked, its_agent], &[]),
        Origin::Outside
    );

    // An agent that starts another with its history names both.
    let both = with(
        spawned("bbbb-one", "aaaa-root"),
        json!({ "payload": { "forked_from_id": "aaaa-root" } }),
    );

    assert_eq!(
        origin_of("fork-agent", &[("bbbb-one", both)], &[]),
        Origin::Neore
    );
}

#[test]
fn rule_7_an_impossible_total_is_no_start_for_the_next_request() {
    let logs = Logs::new("rule7-impossible");
    let total = |input| count(Value::Null, used(input, 0));

    logs.file(
        "sessions/rollout-x1.jsonl",
        &[
            meta("x1"),
            turn("gpt-a"),
            total(100),
            total(1_000_000_101),
            total(300),
            // This one is possible and has no time, so the next one starts from it.
            at(total(1_000), "tomorrow"),
            total(1_050),
        ],
    );

    let usage = logs.read();

    assert_eq!(usage.unread_lines, 2);
    assert_eq!(counts(&usage.rows[0]), [350, 0, 0, 0, 0, 0]);
}

#[test]
fn rule_11_a_compaction_counts_when_the_event_that_tells_of_it_is_broken() {
    let logs = Logs::new("rule11-broken");

    logs.file(
        "sessions/rollout-x1.jsonl",
        &[
            meta("x1"),
            turn("gpt-a"),
            record("r1", used(500, 5)),
            at(count(used(500, 5), used(500, 5)), "tomorrow"),
            compacted("r1"),
        ],
    );

    let usage = logs.read();

    assert_eq!((usage.unread_lines, usage.rows.len()), (1, 1));
    assert_eq!(counts(&usage.rows[0]), [500, 0, 0, 0, 5, 0]);
}

#[test]
fn rule_11_a_broken_event_does_not_hide_the_record_from_the_one_told_again() {
    let logs = Logs::new("rule11-again");
    let told = || count(used(500, 5), Value::Null);

    logs.file(
        "sessions/rollout-x1.jsonl",
        &[
            meta("x1"),
            turn("gpt-a"),
            record("r1", used(500, 5)),
            at(told(), "tomorrow"),
            told(),
            compacted("r1"),
        ],
    );

    let usage = logs.read();

    assert_eq!((usage.unread_lines, usage.rows.len()), (1, 1));
    assert_eq!(usage.rows[0].answers, 1);
    assert_eq!(counts(&usage.rows[0]), [500, 0, 0, 0, 5, 0]);
}
