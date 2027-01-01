//! What a computer may tell the backend it is paired with (`POST /hosts/agent-usage`, `backend/lunora/agent-usage/post.ts`): the
//! rows of [`super::read`] as the backend takes them, and the check of a whole post before it is signed.
//!
//! Every field is a number, a name of a closed set, or a text of one narrow form, and a field that is not known refuses the post.
//! The limits are the backend's.

use std::collections::{BTreeMap, HashSet};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::{Agent, Day, Origin, Row, Source};
use crate::hmac::to_hex;

const MOST_DAYS: usize = 31;
const MOST_ROWS_PER_DAY: usize = 200;
const MOST_ROWS: usize = 500;
const MOST_TOKENS: u64 = 100_000_000_000;
const MOST_ANSWERS: u64 = 10_000_000;
const MOST_MICRODOLLARS: u64 = 100_000_000_000;
const PICO_PER_MICRODOLLAR: u64 = 1_000_000;
const OTHER: &str = "other";

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[serde(rename_all = "lowercase")]
enum WireOrigin {
    Neore,
    Outside,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WireRow {
    agent: Agent,
    answers: u64,
    cache_read: u64,
    cache_write_1h: u64,
    cache_write_5m: u64,
    check_code: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    cost_microdollars: Option<u64>,
    input: u64,
    model: String,
    origin: WireOrigin,
    output: u64,
    /// A part of `output`.
    reasoning: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct WireDay {
    date: String,
    rows: Vec<WireRow>,
}

/// The rows of every day of `days`, in their order; a day without use has none.
pub fn days(rows: &[Row], days: &[Day]) -> Vec<WireDay> {
    days.iter()
        .map(|day| WireDay {
            date: day.key.clone(),
            rows: rows_of_day(rows.iter().filter(|row| row.day == day.key)),
        })
        .collect()
}

/// The rows of one day under names the backend takes, each once: names that differ only in case are one there, and one it does not
/// take is `other`.
fn rows_of_day<'a>(rows: impl Iterator<Item = &'a Row>) -> Vec<WireRow> {
    let named = rows.map(|row| WireRow {
        agent: row.agent,
        answers: row.answers,
        cache_read: row.tokens.cache_read,
        cache_write_1h: row.tokens.cache_write_1h,
        cache_write_5m: row.tokens.cache_write_5m,
        check_code: row.check.clone(),
        cost_microdollars: row.cost.map(microdollars),
        input: row.tokens.input,
        model: name_of(row),
        origin: match row.origin {
            Origin::Neore => WireOrigin::Neore,
            Origin::Outside => WireOrigin::Outside,
        },
        output: row.tokens.output,
        reasoning: row.tokens.thinking,
    });
    let mut merged = merge(named);

    if merged.len() > MOST_ROWS_PER_DAY {
        // A post is of one source, so this many rows of `other` at most: one for each of its agents and origins.
        let agents = Source::ALL.iter().map(|source| source.agents().len()).max();
        let others = agents.unwrap_or(1) * [WireOrigin::Neore, WireOrigin::Outside].len();

        merged.sort_by_key(|row| std::cmp::Reverse(row.tokens()));

        for row in &mut merged[MOST_ROWS_PER_DAY - others..] {
            OTHER.clone_into(&mut row.model);
        }

        merged = merge(merged.into_iter());
    }

    for row in &mut merged {
        row.limit();
    }

    merged
}

/// What one model used, as the person's own page takes it.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WireModel {
    #[serde(skip_serializing_if = "Option::is_none")]
    cost_microdollars: Option<u64>,
    model: String,
    tokens: u64,
}

/// The models of the rows of one span, the most used first, under the names a post would have.
pub fn models(rows: &[Row]) -> Vec<WireModel> {
    let mut sums: BTreeMap<String, (u64, Option<u64>)> = BTreeMap::new();

    for row in rows {
        let (tokens, cost) = sums.entry(name_of(row)).or_insert((0, Some(0)));

        *tokens = tokens.saturating_add(row.tokens.total());
        *cost = cost.zip(row.cost).map(|(a, b)| a.saturating_add(b));
    }

    let mut models: Vec<WireModel> = sums
        .into_iter()
        .map(|(model, (tokens, cost))| WireModel {
            cost_microdollars: cost.map(microdollars),
            model,
            tokens,
        })
        .collect();

    models.sort_by_key(|model| std::cmp::Reverse(model.tokens));
    models
}

/// The name the backend takes for a row's model, `other` for one it does not take.
fn name_of(row: &Row) -> String {
    let model = row.model.to_ascii_lowercase();

    if is_model(&model) {
        model
    } else {
        OTHER.to_owned()
    }
}

fn microdollars(pico: u64) -> u64 {
    pico.saturating_add(PICO_PER_MICRODOLLAR / 2) / PICO_PER_MICRODOLLAR
}

/// One row for each agent, model and origin.
fn merge(rows: impl Iterator<Item = WireRow>) -> Vec<WireRow> {
    let mut merged: BTreeMap<(Agent, String, WireOrigin), Vec<WireRow>> = BTreeMap::new();

    for row in rows {
        merged
            .entry((row.agent, row.model.clone(), row.origin))
            .or_default()
            .push(row);
    }

    merged
        .into_values()
        .filter_map(|same| {
            // The ids of the answers are gone by now, so the code is one over the codes: still the same for the same answers.
            let code = (same.len() > 1).then(|| {
                let mut codes: Vec<&str> = same.iter().map(|row| row.check_code.as_str()).collect();

                codes.sort_unstable();
                to_hex(&Sha256::digest(codes.concat()))
            });
            let mut sum = same.into_iter().reduce(WireRow::plus)?;

            if let Some(code) = code {
                sum.check_code = code;
            }

            Some(sum)
        })
        .collect()
}

impl WireRow {
    fn tokens(&self) -> u64 {
        [
            self.input,
            self.cache_read,
            self.cache_write_5m,
            self.cache_write_1h,
            self.output,
        ]
        .into_iter()
        .fold(0, u64::saturating_add)
    }

    fn plus(mut self, other: WireRow) -> WireRow {
        for (sum, more) in [
            (&mut self.answers, other.answers),
            (&mut self.cache_read, other.cache_read),
            (&mut self.cache_write_1h, other.cache_write_1h),
            (&mut self.cache_write_5m, other.cache_write_5m),
            (&mut self.input, other.input),
            (&mut self.output, other.output),
            (&mut self.reasoning, other.reasoning),
        ] {
            *sum = sum.saturating_add(more);
        }

        self.cost_microdollars = self
            .cost_microdollars
            .zip(other.cost_microdollars)
            .map(|(a, b)| a.saturating_add(b));
        self
    }

    /// Holds the numbers to what the backend takes: one count out of all reason would have the whole post refused.
    fn limit(&mut self) {
        self.answers = self.answers.min(MOST_ANSWERS);

        for count in [
            &mut self.cache_read,
            &mut self.cache_write_1h,
            &mut self.cache_write_5m,
            &mut self.input,
            &mut self.output,
        ] {
            *count = (*count).min(MOST_TOKENS);
        }

        self.reasoning = self.reasoning.min(self.output);
        self.cost_microdollars = self
            .cost_microdollars
            .map(|cost| cost.min(MOST_MICRODOLLARS));
    }

    fn is_valid(&self) -> bool {
        let mut limited = self.clone();

        limited.limit();
        limited == *self && is_model(&self.model) && is_check_code(&self.check_code)
    }
}

/// What a post says, whatever it is.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Post {
    v: u32,
    kind: String,
    op: Op,
    device_id: String,
    #[serde(rename = "issuedAt")]
    _issued_at: u64,
    time_zone: Option<String>,
    days: Option<Vec<WireDay>>,
    /// Whose rows it is about. A backend from before Pi knows no such key, so a post about Claude Code and Codex goes without it.
    agents: Option<Vec<Agent>>,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Op {
    /// Forget what this computer sent.
    Clear,
    /// These days, whole.
    Days,
}

/// A post of the form.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Asked {
    pub op: Op,
    pub device_id: String,
    /// Whose rows it replaces or deletes; `None` for a deletion of all of them.
    pub source: Option<Source>,
}

/// What `payload` asks of the backend for the computer it names. `None` when any part of it is not of the form:
/// this is the last look at what leaves the computer.
pub fn judge(payload: &str) -> Option<Asked> {
    // Typed, so a key that is not known or is there twice refuses the post. A parsed `Value` would keep the last of two and sign both.
    let post: Post = serde_json::from_str(payload).ok()?;
    let source = match &post.agents {
        Some(agents) => Some(
            Source::ALL
                .into_iter()
                .find(|source| source.agents() == agents)?,
        ),
        None => (post.op == Op::Days).then_some(Source::ClaudeAndCodex),
    };
    let is_whole = match (post.op, source, &post.time_zone, &post.days) {
        (Op::Clear, _, None, None) => true,
        (Op::Days, Some(source), Some(zone), Some(days)) => {
            is_time_zone(zone) && are_days(days, source.agents())
        }
        _ => false,
    };

    (post.v == 1 && post.kind == "agent_usage" && is_whole).then_some(Asked {
        op: post.op,
        device_id: post.device_id,
        source,
    })
}

fn are_days(days: &[WireDay], agents: &[Agent]) -> bool {
    let dates: HashSet<&str> = days.iter().map(|day| day.date.as_str()).collect();

    (1..=MOST_DAYS).contains(&days.len())
        && dates.len() == days.len()
        && days.iter().map(|day| day.rows.len()).sum::<usize>() <= MOST_ROWS
        && days.iter().all(|day| {
            let names: HashSet<_> = day
                .rows
                .iter()
                .map(|row| (row.agent, row.origin, &row.model))
                .collect();

            is_date(&day.date)
                && day.rows.len() <= MOST_ROWS_PER_DAY
                && names.len() == day.rows.len()
                && day
                    .rows
                    .iter()
                    .all(|row| agents.contains(&row.agent) && row.is_valid())
        })
}

/// `2026-12-30`.
pub(crate) fn is_date(text: &str) -> bool {
    let number = |range: std::ops::Range<usize>| -> Option<u32> {
        text.get(range)
            .filter(|part| part.bytes().all(|byte| byte.is_ascii_digit()))?
            .parse()
            .ok()
    };

    text.len() == 10
        && text.starts_with("20")
        && text.as_bytes()[4] == b'-'
        && text.as_bytes()[7] == b'-'
        && number(0..4).is_some()
        && number(5..7).is_some_and(|month| (1..=12).contains(&month))
        && number(8..10).is_some_and(|day| (1..=31).contains(&day))
}

/// A plain model id in lower case: no path, no address, no number long enough to be an account's.
fn is_model(name: &str) -> bool {
    const LONG_NUMBER: usize = 9;

    (1..=64).contains(&name.len())
        && name.as_bytes()[0].is_ascii_alphanumeric()
        && name
            .bytes()
            .all(|byte| matches!(byte, b'a'..=b'z' | b'0'..=b'9' | b'.' | b':' | b'_' | b'-'))
        && !name.starts_with("arn:")
        && !name
            .as_bytes()
            .windows(LONG_NUMBER)
            .any(|part| part.iter().all(u8::is_ascii_digit))
}

fn is_check_code(code: &str) -> bool {
    code.len() == 64
        && code
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

/// The form of a name of the time zone database: `UTC`, `Europe/Berlin`, `America/Argentina/Buenos_Aires`, `Etc/GMT+5`.
fn is_time_zone(name: &str) -> bool {
    let parts: Vec<&str> = name.split('/').collect();

    parts.len() <= 3
        && parts.iter().all(|part| {
            (1..=32).contains(&part.len())
                && part.as_bytes()[0].is_ascii_alphabetic()
                && part
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'+'))
        })
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};

    use super::super::Tokens;
    use super::*;

    const CODE: &str = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";

    fn row(model: &str, input: u64, cost: Option<u64>) -> Row {
        Row {
            day: "2026-03-02".to_owned(),
            agent: Agent::ClaudeCode,
            model: model.to_owned(),
            origin: Origin::Outside,
            tokens: Tokens {
                input,
                output: 3,
                thinking: 2,
                ..Tokens::default()
            },
            answers: 1,
            cost,
            check: to_hex(&Sha256::digest(model)),
        }
    }

    fn monday() -> Vec<Day> {
        vec![Day {
            from: 0,
            to: 1,
            key: "2026-03-02".to_owned(),
        }]
    }

    fn wire_row() -> Value {
        json!({ "agent": "claude", "answers": 1, "cacheRead": 0, "cacheWrite1h": 0, "cacheWrite5m": 0, "checkCode": CODE, "costMicrodollars": 5, "input": 1,
            "model": "claude-a", "origin": "outside", "output": 3, "reasoning": 2 })
    }

    fn post() -> Value {
        json!({ "v": 1, "kind": "agent_usage", "op": "days", "deviceId": "dev1", "issuedAt": 1, "timeZone": "Europe/Berlin",
            "days": [{ "date": "2026-03-02", "rows": [wire_row()] }] })
    }

    fn with(pointer: &str, key: &str, value: Value) -> String {
        let mut post = post();

        post.pointer_mut(pointer).unwrap()[key] = value;
        post.to_string()
    }

    #[test]
    fn a_row_is_told_in_the_backends_words_and_a_day_without_use_has_none() {
        let mut asked = monday();

        asked.push(Day {
            from: 1,
            to: 2,
            key: "2026-03-03".to_owned(),
        });

        // 1.4999 microdollars and a model without a price.
        let said = days(
            &[row("claude-a", 7, Some(1_499_999)), row("other", 1, None)],
            &asked,
        );

        assert_eq!(
            serde_json::to_value(&said).unwrap(),
            json!([
                { "date": "2026-03-02", "rows": [
                    { "agent": "claude", "answers": 1, "cacheRead": 0, "cacheWrite1h": 0, "cacheWrite5m": 0, "checkCode": to_hex(&Sha256::digest("claude-a")),
                      "costMicrodollars": 1, "input": 7, "model": "claude-a", "origin": "outside", "output": 3, "reasoning": 2 },
                    { "agent": "claude", "answers": 1, "cacheRead": 0, "cacheWrite1h": 0, "cacheWrite5m": 0, "checkCode": to_hex(&Sha256::digest("other")),
                      "input": 1, "model": "other", "origin": "outside", "output": 3, "reasoning": 2 },
                ] },
                { "date": "2026-03-03", "rows": [] },
            ])
        );
    }

    #[test]
    fn the_models_of_a_span_are_added_up_over_the_origins_and_one_without_a_price_has_none() {
        let in_neore = Row {
            origin: Origin::Neore,
            ..row("claude-a", 7, Some(1_400_000))
        };

        assert_eq!(
            serde_json::to_value(models(&[
                row("maker/model", 1, None),
                row("claude-a", 7, Some(1_400_000)),
                in_neore,
            ]))
            .unwrap(),
            json!([
                { "costMicrodollars": 3, "model": "claude-a", "tokens": 20 },
                { "model": "other", "tokens": 4 },
            ])
        );
    }

    #[test]
    fn names_the_backend_takes_for_one_are_added_up_and_one_it_refuses_is_other() {
        let said = days(
            &[
                row("Claude-A", 1, Some(1_000_000)),
                row("claude-a", 2, Some(2_000_000)),
                row("maker/model", 4, Some(1_000_000)),
                row("other", 8, None),
            ],
            &monday(),
        );
        let rows: Vec<_> = said[0]
            .rows
            .iter()
            .map(|row| {
                (
                    row.model.as_str(),
                    row.input,
                    row.answers,
                    row.cost_microdollars,
                )
            })
            .collect();

        assert_eq!(rows, [("claude-a", 3, 2, Some(3)), ("other", 12, 2, None)]);
    }

    #[test]
    fn what_the_reader_gives_is_always_of_the_form() {
        let mut rows: Vec<Row> = (0..300)
            .map(|n| row(&format!("model-{n}"), n, Some(1)))
            .collect();

        rows.push(Row {
            answers: u64::MAX,
            tokens: Tokens {
                input: u64::MAX,
                output: u64::MAX,
                thinking: u64::MAX,
                ..Tokens::default()
            },
            ..row("claude-a", 0, Some(u64::MAX))
        });

        let said = days(&rows, &monday());

        assert!(said[0].rows.len() <= MOST_ROWS_PER_DAY);
        assert!(are_days(&said, Source::ClaudeAndCodex.agents()));
        assert_eq!(
            said[0].rows.iter().map(|row| row.answers).max(),
            Some(MOST_ANSWERS)
        );
        assert_eq!(
            said[0].rows.iter().filter(|row| row.model == OTHER).count(),
            1
        );
    }

    #[test]
    fn a_post_of_the_form_is_taken() {
        let clear = r#"{"v":1,"kind":"agent_usage","op":"clear","deviceId":"dev1","issuedAt":1}"#;

        let asked = |op, source| {
            Some(Asked {
                op,
                device_id: "dev1".to_owned(),
                source,
            })
        };

        assert_eq!(judge(clear), asked(Op::Clear, None));
        assert_eq!(
            judge(&clear.replace("}", r#","agents":["pi"]}"#)),
            asked(Op::Clear, Some(Source::Pi))
        );
        assert_eq!(
            judge(&post().to_string()),
            asked(Op::Days, Some(Source::ClaudeAndCodex))
        );

        let mut pis = post();

        pis["agents"] = json!(["pi"]);
        pis["days"][0]["rows"][0]["agent"] = json!("pi");
        assert_eq!(judge(&pis.to_string()), asked(Op::Days, Some(Source::Pi)));
        pis["agents"] = json!(["opencode"]);
        assert_eq!(judge(&pis.to_string()), None);
        pis["days"][0]["rows"][0]["agent"] = json!("opencode");
        assert_eq!(
            judge(&pis.to_string()),
            asked(Op::Days, Some(Source::OpenCode))
        );

        for zone in ["UTC", "America/Argentina/Buenos_Aires", "Etc/GMT+5"] {
            assert!(
                judge(&with("", "timeZone", json!(zone))).is_some(),
                "{zone}"
            );
        }
    }

    #[test]
    fn a_post_with_anything_else_in_it_is_refused() {
        let row = "/days/0/rows/0";
        let twice = post().to_string().replace(
            r#""model":"claude-a""#,
            r#""model":"my secret","model":"claude-a""#,
        );

        assert!(twice.contains("my secret"));

        let refused = [
            twice,
            "not json".to_owned(),
            with("", "v", json!(2)),
            with("", "kind", json!("turn")),
            with("", "op", json!("clear")),
            with("", "op", json!("read")),
            with("", "issuedAt", json!("now")),
            with("", "note", json!("text")),
            with("", "timeZone", json!("my notes about the project")),
            with("", "timeZone", json!("/Users/me")),
            with("", "timeZone", json!(null)),
            with("", "days", json!([])),
            with(
                "",
                "days",
                json!([{ "date": "2026-03-02", "rows": [] }, { "date": "2026-03-02", "rows": [] }]),
            ),
            with("/days/0", "date", json!("yesterday")),
            with("/days/0", "date", json!("2026-13-02")),
            with("/days/0", "folder", json!("/Users/me")),
            with("/days/0", "rows", json!([wire_row(), wire_row()])),
            with(row, "path", json!("/Users/me/project")),
            with(row, "agent", json!("gemini")),
            // Rows of an agent the post is not about: who ticked one did not tick the other.
            with(row, "agent", json!("pi")),
            with("", "agents", json!(["pi"])),
            with("", "agents", json!(["claude"])),
            with("", "agents", json!(["claude", "codex", "pi"])),
            with("", "agents", json!([])),
            with(row, "origin", json!("home")),
            with(row, "model", json!("/Users/me/model")),
            with(row, "model", json!("me@example.com")),
            with(row, "model", json!("a model")),
            with(row, "model", json!("Claude-A")),
            with(row, "model", json!("arn:aws:model")),
            with(row, "model", json!("model-123456789")),
            with(row, "model", json!("m".repeat(65))),
            with(row, "model", json!("")),
            with(row, "checkCode", json!("session-1")),
            with(row, "checkCode", json!(CODE.to_uppercase())),
            with(row, "input", json!(1.5)),
            with(row, "input", json!(-1)),
            with(row, "input", json!("1")),
            with(row, "input", json!(MOST_TOKENS + 1)),
            with(row, "answers", json!(MOST_ANSWERS + 1)),
            with(row, "reasoning", json!(4)),
            with(row, "costMicrodollars", json!(MOST_MICRODOLLARS + 1)),
        ];

        for payload in refused {
            assert_eq!(judge(&payload), None, "{payload}");
        }
    }

    #[test]
    fn a_post_over_a_limit_is_refused() {
        let day = |n: usize, rows: usize| {
            let rows: Vec<Value> = (0..rows)
                .map(|row| {
                    let mut value = wire_row();

                    value["model"] = json!(format!("model-{row}"));
                    value
                })
                .collect();

            json!({ "date": format!("2026-03-{n:02}"), "rows": rows })
        };
        let of = |days: Vec<Value>| judge(&with("", "days", json!(days)));

        assert!(of((1..=31).map(|n| day(n, 16)).collect()).is_some());
        assert!(of(vec![day(1, 201)]).is_none());
        assert!(of((1..=3).map(|n| day(n, 167)).collect()).is_none());
        assert!(of((1..=31)
            .map(|n| day(n, 1))
            .chain([json!({ "date": "2026-04-01", "rows": [] })])
            .collect())
        .is_none());
    }
}
