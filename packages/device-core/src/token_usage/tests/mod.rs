//! Log files written here by hand and read through [`read_at`]: one test per counting rule, in the file of its agent, and here what
//! holds for both. Every id and number is made up.

mod claude;
mod codex;
mod opencode;
mod pi;
mod walk;
mod window;

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::time::Duration;

use serde_json::{json, Value};

use super::clock::{DAY, SECOND};
use super::walk as reading;
use super::*;
use crate::test_dir::TestDir;

const HOUR: i64 = 3_600 * SECOND;

/// 2026-03-02T00:00:00Z.
const MONDAY: i64 = 1_772_409_600 * SECOND;

/// Two days in UTC, two models of each agent with round prices, one of them with every special price.
pub(super) const PRICES: &str = r#"{ "object": "list", "data": [
    { "id": "claude-a", "provider": "anthropic", "input_per_million": 10, "output_per_million": 50,
      "cached_input_per_million": 1, "cache_write_per_million": 12.5, "cache_write_1h_per_million": 20,
      "speeds": { "fast": { "input_per_million": 20, "output_per_million": 100 } } },
    { "id": "claude-b", "provider": "anthropic", "input_per_million": 2, "output_per_million": 8 },
    { "id": "gpt-a", "provider": "openai", "input_per_million": 4, "output_per_million": 16, "cached_input_per_million": 0.4,
      "context_tiers": [{ "above_prompt_tokens": 1000, "input_per_million": 8, "output_per_million": 24, "cached_input_per_million": 0.8 }],
      "speeds": { "fast": { "input_per_million": 10, "output_per_million": 40 },
                  "flex": { "input_per_million": 2, "output_per_million": 8 },
                  "ultrafast": { "input_per_million": 40, "output_per_million": 160 } } }
] }"#;

pub(super) const PICO: u64 = 1_000_000;

fn day(key: &str, from: i64, to: i64) -> Day {
    Day {
        from,
        to,
        key: key.into(),
    }
}

fn two_days() -> Vec<Day> {
    vec![
        day("2026-03-02", MONDAY, MONDAY + DAY),
        day("2026-03-03", MONDAY + DAY, MONDAY + 2 * DAY),
    ]
}

/// A home folder with the logs a test writes, and what to read them with.
struct Logs {
    dir: TestDir,
    days: Vec<Day>,
    limits: Limits,
    neore: HashSet<String>,
    now: i64,
    /// Files, by a part of their name, that last changed before every day.
    old: Vec<&'static str>,
    prices: Prices,
}

impl Logs {
    fn new(name: &str) -> Logs {
        Logs {
            dir: TestDir::new(&format!("usage-{name}")).canonical(),
            days: two_days(),
            limits: Limits::default(),
            neore: HashSet::new(),
            now: MONDAY + DAY,
            old: Vec::new(),
            prices: Prices::parse(PRICES).unwrap(),
        }
    }

    /// Name by name: below the prefix `canonicalize` gives on Windows a `/` is not a separator.
    fn at(&self, path: &str) -> PathBuf {
        path.split('/')
            .fold(self.dir.to_path_buf(), |path, name| path.join(name))
    }

    fn folders(&self) -> Folders {
        Folders {
            claude: vec![self.dir.join("claude")],
            codex: vec![
                self.dir.join("sessions"),
                self.dir.join("archived_sessions"),
            ],
            pi: vec![self.dir.join("pi")],
            opencode: vec![self.dir.join("opencode")],
            opencode_databases: Vec::new(),
        }
    }

    fn text(&self, file: &str, text: &str) -> PathBuf {
        let path = self.at(file);

        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, text).unwrap();
        path
    }

    fn file(&self, file: &str, lines: &[Value]) -> PathBuf {
        let text: String = lines.iter().map(|line| format!("{line}\n")).collect();

        self.text(file, &text)
    }

    fn try_read(&self, cancel: &AtomicBool) -> Result<Usage, Stopped> {
        let request = Request {
            folders: &self.folders(),
            days: &self.days,
            neore_sessions: &self.neore,
            prices: &self.prices,
            limits: self.limits,
            cancel,
        };

        read_at(&request, self.now, &|file, handle| {
            self.changed_at(file, handle)
        })
    }

    fn changed_at(&self, file: &LogFile, handle: &std::fs::File) -> Option<i64> {
        let name = file.path.file_name()?.to_str()?;

        if self.old.iter().any(|old| name.contains(old)) {
            Some(0)
        } else {
            reading::changed_at(file, handle)
        }
    }

    fn read(&self) -> Usage {
        self.try_read(&AtomicBool::new(false)).unwrap()
    }

    /// The rows, when everything could be read.
    fn rows(&self) -> Vec<Row> {
        let usage = self.read();

        assert_eq!(
            (
                usage.unread_files,
                usage.unread_lines,
                usage.forks_without_parent
            ),
            (0, 0, 0)
        );
        usage.rows
    }

    /// The one row.
    fn row(&self) -> Row {
        let [row] = <[Row; 1]>::try_from(self.rows()).unwrap();

        row
    }
}

/// `(input, cache read, cache write 5m, cache write 1h, output, thinking)`
fn counts(row: &Row) -> [u64; 6] {
    let t = &row.tokens;

    [
        t.input,
        t.cache_read,
        t.cache_write_5m,
        t.cache_write_1h,
        t.output,
        t.thinking,
    ]
}

/// Lays the fields of `more` over those of `base`, folder by folder.
fn with(mut base: Value, more: Value) -> Value {
    fn lay(base: &mut Value, more: Value) {
        match (base, more) {
            (Value::Object(base), Value::Object(more)) => {
                for (key, value) in more {
                    lay(base.entry(key).or_insert(Value::Null), value);
                }
            }
            (base, more) => *base = more,
        }
    }

    lay(&mut base, more);
    base
}

fn at(line: Value, time: &str) -> Value {
    with(line, json!({ "timestamp": time }))
}

/// A line of Claude Code at noon of the first day: session `s1`, 10 tokens in, `output` out.
fn claude(message: &str, request: Option<&str>, output: u64) -> Value {
    let line = json!({
        "type": "assistant",
        "sessionId": "s1",
        "timestamp": "2026-03-02T12:00:00.000Z",
        "isSidechain": false,
        "message": {
            "id": message,
            "model": "claude-a",
            "usage": { "input_tokens": 10, "output_tokens": output },
        },
    });

    match request {
        Some(request) => with(line, json!({ "requestId": request })),
        None => line,
    }
}

/// A line of Codex at noon of the first day.
fn codex(kind: &str, payload: Value) -> Value {
    json!({ "timestamp": "2026-03-02T12:00:00.000Z", "type": kind, "payload": payload })
}

fn meta(id: &str) -> Value {
    codex("session_meta", json!({ "id": id, "source": "cli" }))
}

fn fork(id: &str, parent: &str) -> Value {
    codex(
        "session_meta",
        json!({ "id": id, "forked_from_id": parent, "source": "cli" }),
    )
}

fn turn(model: &str) -> Value {
    codex("turn_context", json!({ "model": model }))
}

/// `input` and `output` tokens.
fn used(input: u64, output: u64) -> Value {
    json!({ "input_tokens": input, "output_tokens": output, "total_tokens": input + output })
}

fn count(last: Value, total: Value) -> Value {
    codex(
        "event_msg",
        json!({ "type": "token_count", "info": { "last_token_usage": last, "total_token_usage": total } }),
    )
}

#[test]
fn rule_13_a_broken_line_is_counted_and_makes_no_row() {
    let logs = Logs::new("rule13");
    let usage = |usage| {
        with(
            claude("msg_9", Some("req_9"), 1),
            json!({ "message": { "usage": usage } }),
        )
    };
    let claude_lines = [
        // A huge number, one that does not fit, a negative one, text.
        usage(json!({ "input_tokens": u64::MAX, "output_tokens": u64::MAX })),
        usage(json!({ "input_tokens": 1e300 })),
        usage(json!({ "input_tokens": -5 })),
        usage(json!({ "output_tokens": "12" })),
        // Microseconds, the far future, before the agents, no time at all.
        with(
            claude("msg_9", None, 1),
            json!({ "timestamp": MONDAY * 1000 }),
        ),
        at(claude("msg_9", None, 1), "50000-01-01T00:00:00Z"),
        at(claude("msg_9", None, 1), "2099-01-01T00:00:00Z"),
        at(claude("msg_9", None, 1), "1970-01-21T12:00:00Z"),
        at(claude("msg_9", None, 1), "yesterday \u{1f600}"),
        with(claude("msg_9", None, 1), json!({ "timestamp": null })),
    ];
    let mut text: String = claude_lines
        .iter()
        .map(|line| format!("{line}\n"))
        .collect();

    text.push_str("{\"type\":\"assistant\",\"usage\"\n");
    text.push_str(&format!("{}\n", claude("msg_1", Some("req_1"), 5)));
    // The agent is still writing this one.
    text.push_str("{\"type\":\"assistant\",\"message\":{\"usage\":{\"inp");
    logs.text("claude/p/s1.jsonl", &text);
    logs.file(
        "sessions/rollout-x1.jsonl",
        &[
            meta("x1"),
            turn("gpt-a"),
            count(used(u64::MAX / 2, 1), used(u64::MAX / 2, 1)),
            count(json!({ "input_tokens": -1 }), Value::Null),
            at(count(used(10, 1), used(20, 2)), "tomorrow"),
            count(used(30, 3), used(50, 5)),
        ],
    );

    let usage = logs.read();
    let found: Vec<_> = usage
        .rows
        .iter()
        .map(|row| (row.day.as_str(), row.answers))
        .collect();

    assert_eq!(found, [("2026-03-02", 1), ("2026-03-02", 1)]);
    assert_eq!((usage.unread_lines, usage.unread_files), (11 + 3, 0));
}

#[test]
fn rule_14_a_day_is_the_persons_own_and_as_long_as_it_is() {
    let mut logs = Logs::new("rule14");

    // New York: five hours behind, four from 2 o'clock on 8 March 2026, a day of 23 hours.
    let sunday = MONDAY + 6 * DAY + 5 * HOUR;

    logs.days = vec![
        day("2026-03-07", sunday - DAY, sunday),
        day("2026-03-08", sunday, sunday + 23 * HOUR),
        day("2026-03-09", sunday + 23 * HOUR, sunday + 47 * HOUR),
    ];

    let line = |id: &str, time| at(claude(id, Some(id), 1), time);

    logs.file(
        "claude/p/s1.jsonl",
        &[
            line("msg_1", "2026-03-08T04:30:00Z"), // 23:30 on the 7th
            line("msg_2", "2026-03-07T23:30:00-05:00"),
            line("msg_3", "2026-03-08T05:00:00.000Z"), // midnight
            line("msg_4", "2026-03-09T03:59:59.999Z"), // the last moment of the 8th
            line("msg_5", "2026-03-09T04:00:00Z"),
            line("msg_6", "2026-03-07T04:59:59Z"), // before the first day
            line("msg_7", "2026-03-10T04:00:00Z"), // after the last
        ],
    );

    let found: Vec<_> = logs
        .rows()
        .iter()
        .map(|row| (row.day.clone(), row.answers))
        .collect();
    let expected = [("2026-03-07", 2), ("2026-03-08", 2), ("2026-03-09", 1)];

    assert_eq!(
        found,
        expected.map(|(day, answers)| (day.to_owned(), answers))
    );
}

#[test]
fn neores_own_sessions_are_told_apart_with_their_sub_agents() {
    let mut logs = Logs::new("origin");

    logs.neore.extend(["s1".into(), "x1".into()]);
    logs.file(
        "claude/p/s1/subagents/agent-1.jsonl",
        &[with(
            claude("msg_1", Some("req_1"), 1),
            json!({ "isSidechain": true }),
        )],
    );
    logs.file(
        "claude/p/s2.jsonl",
        &[with(
            claude("msg_2", Some("req_2"), 1),
            json!({ "sessionId": "s2" }),
        )],
    );
    logs.file(
        "sessions/rollout-x1.jsonl",
        &[meta("x1"), turn("gpt-a"), count(used(1, 1), used(1, 1))],
    );

    let found: Vec<_> = logs
        .rows()
        .iter()
        .map(|row| (row.agent, row.origin))
        .collect();

    assert_eq!(
        found,
        [
            (Agent::ClaudeCode, Origin::Neore),
            (Agent::ClaudeCode, Origin::Outside),
            (Agent::Codex, Origin::Neore),
        ]
    );
}

#[test]
fn a_reading_that_is_stopped_gives_no_rows() {
    let mut logs = Logs::new("stopped");

    logs.file("claude/p/s1.jsonl", &[claude("msg_1", Some("req_1"), 1)]);
    assert_eq!(
        logs.try_read(&AtomicBool::new(true)),
        Err(Stopped::Cancelled)
    );

    logs.limits.time = Duration::ZERO;
    assert_eq!(
        logs.try_read(&AtomicBool::new(false)),
        Err(Stopped::OutOfTime)
    );
}

#[test]
fn a_line_newer_than_the_days_asked_for_is_no_broken_line() {
    let mut logs = Logs::new("newer");
    let line = |id: &str, time| at(claude(id, Some(id), 1), time);

    logs.now = MONDAY + 30 * DAY; // 1 April
    logs.file(
        "claude/p/s1.jsonl",
        &[
            line("msg_1", "2026-03-02T12:00:00Z"),
            line("msg_2", "2026-03-20T12:00:00Z"),
            line("msg_3", "2026-04-01T12:00:00Z"), // the clock of another computer
        ],
    );
    assert_eq!(logs.row().answers, 1);

    logs.file(
        "claude/p/s2.jsonl",
        &[line("msg_4", "2026-04-02T00:00:00Z")],
    );
    assert_eq!(logs.read().unread_lines, 1);
}

#[test]
fn a_row_names_a_model_only_as_the_price_list_does() {
    let mut logs = Logs::new("names");
    let called = |id: &str, model| {
        with(
            claude(id, Some(id), 1),
            json!({ "message": { "model": model } }),
        )
    };

    logs.file(
        "claude/p/s1.jsonl",
        &[
            called("msg_1", json!("us.anthropic.claude-a-20250929-v1:0")),
            called("msg_2", json!("claude-a")),
            called("msg_3", json!("10.0.0.5:8080")),
            called("msg_4", json!("payroll-draft.gguf")),
            called("msg_5", Value::Null),
        ],
    );
    logs.file(
        "sessions/rollout-x1.jsonl",
        &[
            meta("x1"),
            turn("ft:gpt-a:acme-corp:payroll:abc123"),
            count(used(1, 1), used(1, 1)),
        ],
    );

    let models = |logs: &Logs| -> Vec<_> {
        logs.rows()
            .into_iter()
            .map(|row| (row.agent, row.model, row.answers, row.cost.is_some()))
            .collect()
    };
    let row = |agent, model: &str, answers, priced| (agent, model.to_owned(), answers, priced);

    assert_eq!(
        models(&logs),
        [
            row(Agent::ClaudeCode, "claude-a", 2, true),
            row(Agent::ClaudeCode, "other", 2, false),
            row(Agent::ClaudeCode, "unknown", 1, false),
            row(Agent::Codex, "other", 1, false),
        ]
    );

    logs.prices = Prices::default();
    assert_eq!(
        models(&logs),
        [
            row(Agent::ClaudeCode, "other", 4, false),
            row(Agent::ClaudeCode, "unknown", 1, false),
            row(Agent::Codex, "other", 1, false),
        ]
    );
}
