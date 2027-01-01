//! The five hours a plan's limit is counted over.

use serde_json::json;

use super::super::window::{read_window_at, WINDOW};
use super::*;

const MINUTE: i64 = 60 * SECOND;

/// The time of a test: Wednesday, 2026-03-04T12:00:00Z. The logs are read from Monday at noon on.
const NOW: i64 = MONDAY + 2 * DAY + 12 * HOUR;

fn window(logs: &Logs, agent: Agent, ends_at: Option<i64>) -> Option<Window> {
    read_window_at(
        &WindowRequest {
            agent,
            ends_at,
            folders: &logs.folders(),
            prices: &logs.prices,
            limits: logs.limits,
            cancel: &AtomicBool::new(false),
        },
        NOW,
        &|file, handle| logs.changed_at(file, handle),
    )
    .unwrap()
}

/// Answers of Claude Code this long before now, of 10 tokens in and 1 out each.
fn answers(logs: &Logs, before: &[i64]) {
    let lines: Vec<Value> = before
        .iter()
        .map(|before| {
            let line = claude(&format!("msg_{before}"), Some("req"), 1);

            with(line, json!({ "timestamp": NOW - before }))
        })
        .collect();

    logs.file("claude/project/s1.jsonl", &lines);
}

/// When the window of these answers began, as long before now, and the answers in it.
fn began(name: &str, before: &[i64]) -> Option<(i64, u64)> {
    let logs = Logs::new(&format!("window-{name}"));

    answers(&logs, before);

    let window = window(&logs, Agent::ClaudeCode, None)?;

    assert_eq!(window.to - window.from, WINDOW);

    Some((
        NOW - window.from,
        window.usage.rows.iter().map(|row| row.answers).sum(),
    ))
}

#[test]
fn a_reset_the_agent_named_makes_the_window() {
    let logs = Logs::new("window-told");
    let ends = NOW + HOUR;

    // The last one before the window, its first, and one of now.
    answers(&logs, &[4 * HOUR + 1, 4 * HOUR, 0]);

    let told = window(&logs, Agent::ClaudeCode, Some(ends)).unwrap();

    assert_eq!((told.from, told.to), (NOW - 4 * HOUR, ends));
    assert_eq!(told.usage.rows.len(), 1);
    assert_eq!(told.usage.rows[0].answers, 2);

    // One that is over does not say which window goes on, and the logs do: they are quiet up to its first answer.
    answers(&logs, &[4 * HOUR, 0]);

    let settled = window(&logs, Agent::ClaudeCode, Some(NOW)).unwrap();

    assert_eq!(settled.from, NOW - 4 * HOUR);
    assert_eq!(settled.usage.rows[0].answers, 2);
}

#[test]
fn a_window_begins_with_the_first_answer_after_the_last_one_ended() {
    // After a night: the first of the day.
    assert_eq!(
        began("night", &[20 * HOUR, 3 * HOUR, HOUR]),
        Some((3 * HOUR, 2))
    );
    // The one that began eight hours ago ended three hours ago, in the middle of the work.
    assert_eq!(
        began(
            "chain",
            &[30 * HOUR, 8 * HOUR, 5 * HOUR, 3 * HOUR + 1, 2 * HOUR, HOUR]
        ),
        Some((2 * HOUR, 2))
    );
    // To the millisecond: five hours after its first answer it is over.
    assert_eq!(
        began("edge", &[30 * HOUR, 7 * HOUR, 2 * HOUR, HOUR]),
        Some((2 * HOUR, 2))
    );
}

#[test]
fn a_window_is_counted_from_the_full_hour_and_never_from_before_the_last_ones_end() {
    // 9:20: from nine to two.
    assert_eq!(
        began("hour", &[30 * HOUR, 2 * HOUR + 40 * MINUTE, HOUR]),
        Some((3 * HOUR, 2))
    );
    // 5:50 makes one from five to ten. An answer of 9:59 is still in it, one of 10:10 begins the next at ten.
    assert_eq!(
        began(
            "hours",
            &[
                30 * HOUR,
                6 * HOUR + 10 * MINUTE,
                2 * HOUR + MINUTE,
                HOUR + 50 * MINUTE,
                HOUR
            ]
        ),
        Some((2 * HOUR, 2))
    );
    // 7:10, and it is noon: over now, not in ten minutes.
    assert_eq!(began("over-by-the-hour", &[4 * HOUR + 50 * MINUTE]), None);
}

#[test]
fn no_window_is_named_when_none_goes_on_or_the_logs_do_not_settle_it() {
    // Over, and nothing since.
    assert_eq!(began("over", &[30 * HOUR, 5 * HOUR]), None);
    assert_eq!(began("empty", &[]), None);

    // Work without a break of five hours in all of the two days: any of the answers may be the first of a window.
    let busy: Vec<i64> = (0..12).map(|place| place * 4 * HOUR + MINUTE).collect();

    assert_eq!(began("busy", &busy), None);

    // The first answer of all is one only if the logs are quiet for five hours before it.
    let late: Vec<i64> = busy.iter().copied().filter(|at| *at < 43 * HOUR).collect();

    assert!(began("late", &late).is_some());
}

#[test]
fn what_could_not_be_read_may_be_the_first_answer_so_no_window_is_guessed() {
    let logs = Logs::new("window-unread");

    answers(&logs, &[HOUR]);
    assert!(window(&logs, Agent::ClaudeCode, None).is_some());

    logs.text("claude/project/s2.jsonl", "{ \"assistant\" \"usage\"\n");
    assert_eq!(window(&logs, Agent::ClaudeCode, None), None);

    // With the agent's own word the times are sure, and only the numbers are a floor.
    let told = window(&logs, Agent::ClaudeCode, Some(NOW + HOUR)).unwrap();

    assert_eq!(told.usage.unread_lines, 1);
    assert_eq!(told.usage.rows[0].answers, 1);
}

/// A `token_count` this long before now, with what it says of the plan.
fn limited(before: i64, tokens: u64, rate_limits: Value) -> Value {
    let line = count(used(tokens, 1), used(tokens, 1));

    with(
        line,
        json!({ "timestamp": NOW - before, "payload": { "rate_limits": rate_limits } }),
    )
}

fn five_hours(ends: i64) -> Value {
    json!({ "used_percent": 4.5, "window_minutes": 300, "resets_at": ends / SECOND })
}

fn weekly() -> Value {
    json!({ "used_percent": 40, "window_minutes": 10_080, "resets_at": (NOW + 3 * DAY) / SECOND })
}

#[test]
fn codex_names_the_window_in_its_own_log() {
    let logs = Logs::new("window-codex");
    let before =
        json!({ "limit_id": "codex", "primary": five_hours(NOW - HOUR), "secondary": weekly() });
    let old =
        json!({ "limit_id": "codex", "primary": five_hours(NOW + HOUR), "secondary": weekly() });
    // The plan's limits were cleared: another five hours began.
    let latest = json!({ "primary": weekly(), "secondary": five_hours(NOW + 2 * HOUR) });
    let of_a_model = json!({ "limit_id": "codex_other", "primary": five_hours(NOW + 4 * HOUR) });

    logs.file(
        "sessions/rollout-x1.jsonl",
        &[
            meta("x1"),
            turn("gpt-a"),
            limited(7 * HOUR, 10, before),
            limited(200 * MINUTE, 20, old),
            limited(2 * HOUR, 30, latest),
            limited(HOUR, 40, of_a_model),
        ],
    );

    let own = window(&logs, Agent::Codex, None).unwrap();

    assert_eq!((own.from, own.to), (NOW - 3 * HOUR, NOW + 2 * HOUR));
    assert_eq!(own.usage.rows[0].answers, 2);

    // The plan's answer goes first.
    let told = window(&logs, Agent::Codex, Some(NOW + HOUR)).unwrap();

    assert_eq!((told.from, told.usage.rows[0].answers), (NOW - 4 * HOUR, 3));
}

#[test]
fn codex_without_a_five_hour_limit_has_no_window_and_an_unknown_form_of_one_costs_no_usage() {
    let logs = Logs::new("window-codex-none");

    logs.file(
        "sessions/rollout-x1.jsonl",
        &[
            meta("x1"),
            turn("gpt-a"),
            limited(4 * HOUR, 10, json!(null)),
            limited(
                3 * HOUR,
                20,
                json!({ "primary": weekly(), "secondary": null }),
            ),
            limited(
                2 * HOUR,
                30,
                json!({ "primary": { "window_minutes": "300" } }),
            ),
            limited(HOUR, 40, json!("none")),
        ],
    );

    assert_eq!(window(&logs, Agent::Codex, None), None);

    let told = window(&logs, Agent::Codex, Some(NOW + HOUR)).unwrap();

    assert_eq!(
        (told.usage.unread_lines, told.usage.rows[0].answers),
        (0, 4)
    );
}

#[test]
fn only_the_logs_of_the_agent_asked_about_are_read() {
    let logs = Logs::new("window-agent");

    answers(&logs, &[HOUR]);
    logs.text("sessions/rollout-x1.jsonl", "{ \"token_count\"\n");

    let claude = window(&logs, Agent::ClaudeCode, None).unwrap();

    assert_eq!(claude.usage.unread_lines, 0);
    assert!(claude
        .usage
        .rows
        .iter()
        .all(|row| row.agent == Agent::ClaudeCode));
}
