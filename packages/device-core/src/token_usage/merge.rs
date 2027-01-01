//! Answers, and the rows they add up to.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::prices::{Name, Prices};
use super::Day;
use crate::hmac::{digest_of, to_hex};

/// The agents whose logs are read, under the backend's names for them.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Agent {
    #[serde(rename = "claude")]
    ClaudeCode,
    Codex,
    Pi,
    OpenCode,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Origin {
    /// A session Neore started.
    Neore,
    Outside,
}

/// Counts of tokens. The kinds do not overlap, except that thinking is a part of the output.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Tokens {
    /// Of the prompt, neither read from the cache nor written to it.
    pub input: u64,
    pub cache_read: u64,
    /// Kept for five minutes, or for as long as a maker with one kind of cache keeps it.
    pub cache_write_5m: u64,
    pub cache_write_1h: u64,
    pub output: u64,
    pub thinking: u64,
}

impl Tokens {
    pub(super) fn prompt(&self) -> u64 {
        self.input
            .saturating_add(self.cache_read)
            .saturating_add(self.cache_write_5m)
            .saturating_add(self.cache_write_1h)
    }

    pub(super) fn total(&self) -> u64 {
        self.prompt().saturating_add(self.output)
    }

    /// Whether every count is one a single request can have. A larger one is a broken line, and would drown the right ones.
    pub(super) fn possible(&self) -> bool {
        const MOST: u64 = 1_000_000_000;

        self.total() <= MOST
    }

    fn add(&mut self, other: &Tokens) {
        for (sum, more) in [
            (&mut self.input, other.input),
            (&mut self.cache_read, other.cache_read),
            (&mut self.cache_write_5m, other.cache_write_5m),
            (&mut self.cache_write_1h, other.cache_write_1h),
            (&mut self.output, other.output),
            (&mut self.thinking, other.thinking),
        ] {
            *sum = sum.saturating_add(more);
        }
    }

    pub(super) fn bytes(&self) -> [[u8; 8]; 6] {
        [
            self.input,
            self.cache_read,
            self.cache_write_5m,
            self.cache_write_1h,
            self.output,
            self.thinking,
        ]
        .map(u64::to_le_bytes)
    }
}

/// The speed a request was asked for. A maker's price list names the ones with a price of their own.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Speed {
    #[default]
    Standard,
    Flex,
    Fast,
    Ultrafast,
}

/// What an id of a log is kept as: the first half of the SHA-256 of its parts. The id itself is dropped with its line.
pub(super) type Id = [u8; 16];

pub(super) fn id(parts: &[&[u8]]) -> Id {
    let mut id = Id::default();

    id.copy_from_slice(&digest_of(parts)[..16]);
    id
}

/// One answer of a model, counted once.
pub(super) struct Answer {
    pub(super) agent: Agent,
    /// The same for the same answer on every computer. It goes into a row's check code, so it holds the log's own random ids and
    /// never a time: a code over one answer could be tried out for the time.
    pub(super) id: Id,
    pub(super) model: Name,
    pub(super) neore: bool,
    pub(super) speed: Speed,
    pub(super) time: i64,
    pub(super) tokens: Tokens,
}

/// What one agent used on one day with one model, in Neore or outside it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Row {
    /// The day's [`Day::key`].
    pub day: String,
    pub agent: Agent,
    pub model: String,
    pub origin: Origin,
    pub tokens: Tokens,
    pub answers: u64,
    /// The estimated price in whole picodollars (a millionth of a millionth of a dollar), so that rows add up exactly. `None`
    /// without a price for the model: unknown, not free.
    pub cost: Option<u64>,
    /// SHA-256 over the sorted ids of the answers, in hex: the same answers on two computers give the same code.
    pub check: String,
}

#[derive(Default)]
struct Sum {
    cost: Option<u64>,
    ids: Vec<Id>,
    tokens: Tokens,
}

/// The rows of `answers` on `days` (oldest first).
pub(super) fn rows(
    answers: impl Iterator<Item = Answer>,
    days: &[Day],
    prices: &Prices,
) -> Vec<Row> {
    let mut sums: BTreeMap<(usize, Agent, Name, Origin), Sum> = BTreeMap::new();

    for answer in answers {
        let after = days.partition_point(|day| day.from <= answer.time);
        let Some(day) = after
            .checked_sub(1)
            .filter(|day| answer.time < days[*day].to)
        else {
            continue;
        };
        let origin = if answer.neore {
            Origin::Neore
        } else {
            Origin::Outside
        };
        let cost = prices.cost(&answer.model, answer.speed, &answer.tokens);
        let sum = sums
            .entry((day, answer.agent, answer.model, origin))
            .or_insert_with(|| Sum {
                cost: Some(0),
                ..Sum::default()
            });

        sum.cost = sum.cost.zip(cost).map(|(a, b)| a.saturating_add(b));
        sum.tokens.add(&answer.tokens);
        sum.ids.push(answer.id);
    }

    sums.into_iter()
        .map(|((day, agent, model, origin), mut sum)| {
            sum.ids.sort_unstable();

            Row {
                day: days[day].key.clone(),
                agent,
                model: model.to_string(),
                origin,
                tokens: sum.tokens,
                answers: sum.ids.len() as u64,
                cost: sum.cost,
                check: to_hex(&Sha256::digest(sum.ids.as_flattened())),
            }
        })
        .collect()
}
