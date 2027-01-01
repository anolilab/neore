//! What a request would cost at the maker's list price. An estimate: a person with a subscription pays something else.

use std::collections::HashMap;
use std::fmt;
use std::sync::Arc;

use serde::Deserialize;

use super::merge::{Speed, Tokens};

/// The answer of the gateway's `GET /v1/agent-prices`.
#[derive(Deserialize)]
struct List {
    data: Vec<Listed>,
}

#[derive(Deserialize)]
struct Listed {
    id: String,
    #[serde(flatten)]
    rates: ListedRates,
    #[serde(default)]
    context_tiers: Vec<ListedTier>,
    #[serde(default)]
    speeds: HashMap<String, ListedRates>,
}

#[derive(Deserialize)]
struct ListedTier {
    above_prompt_tokens: u64,
    #[serde(flatten)]
    rates: ListedRates,
}

/// Dollars per million tokens.
#[derive(Clone, Copy, Deserialize)]
struct ListedRates {
    input_per_million: f64,
    output_per_million: f64,
    cached_input_per_million: Option<f64>,
    cache_write_per_million: Option<f64>,
    cache_write_1h_per_million: Option<f64>,
}

/// Picodollars per token: a dollar per million tokens is a million of them, so a price is a whole number and sums are exact.
#[derive(Clone, Copy, Debug)]
struct Rates {
    input: u64,
    output: u64,
    cache_read: u64,
    cache_write_5m: u64,
    cache_write_1h: u64,
}

impl Rates {
    /// `None` when a price is not one: negative, not a number, or more than any model costs.
    fn of(listed: ListedRates) -> Option<Rates> {
        const PICO_PER_MILLIONTH: f64 = 1e6;
        const MOST: f64 = 1e6;

        let rate = |dollars: f64| {
            (0.0..=MOST)
                .contains(&dollars)
                .then(|| (dollars * PICO_PER_MILLIONTH).round() as u64)
        };
        // A price the list leaves out is the input's.
        let or_input = |dollars: Option<f64>| rate(dollars.unwrap_or(listed.input_per_million));

        Some(Rates {
            input: rate(listed.input_per_million)?,
            output: rate(listed.output_per_million)?,
            cache_read: or_input(listed.cached_input_per_million)?,
            cache_write_5m: or_input(listed.cache_write_per_million)?,
            cache_write_1h: or_input(listed.cache_write_1h_per_million)?,
        })
    }

    fn cost(&self, tokens: &Tokens) -> u64 {
        let sum: u128 = [
            (tokens.input, self.input),
            (tokens.cache_read, self.cache_read),
            (tokens.cache_write_5m, self.cache_write_5m),
            (tokens.cache_write_1h, self.cache_write_1h),
            (tokens.output, self.output),
        ]
        .into_iter()
        .map(|(count, rate)| u128::from(count) * u128::from(rate))
        .sum();

        u64::try_from(sum).unwrap_or(u64::MAX)
    }
}

#[derive(Clone, Debug)]
struct Model {
    rates: Rates,
    /// Smallest first.
    tiers: Vec<(u64, Rates)>,
    speeds: Vec<(Speed, Rates)>,
}

/// The model of an answer, as a row may name it. What a log calls it is free text: an address, a file, a customer's own model. No
/// pattern tells those from an id, so only an id the price list has is given.
#[derive(Clone, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Name {
    /// The list's own id, not the log's text.
    Listed(Arc<str>),
    Other,
    /// The log names none.
    #[default]
    Unknown,
}

impl fmt::Display for Name {
    fn fmt(&self, to: &mut fmt::Formatter) -> fmt::Result {
        to.write_str(match self {
            Name::Listed(id) => id,
            Name::Other => "other",
            Name::Unknown => "unknown",
        })
    }
}

/// The makers' list prices, by model id. They also decide which models a row names: with an empty list, the default, a model is
/// only ever `other` or `unknown`.
#[derive(Clone, Debug, Default)]
pub struct Prices(HashMap<Arc<str>, Model>);

impl Prices {
    /// Reads the body of `GET /v1/agent-prices`; `None` when it is not that. A model with an impossible price is left out.
    pub fn parse(body: &str) -> Option<Prices> {
        let list: List = serde_json::from_str(body).ok()?;
        let model = |listed: &Listed| {
            let mut tiers = listed
                .context_tiers
                .iter()
                .map(|tier| Some((tier.above_prompt_tokens, Rates::of(tier.rates)?)))
                .collect::<Option<Vec<_>>>()?;

            tiers.sort_by_key(|(above, _)| *above);

            Some(Model {
                rates: Rates::of(listed.rates)?,
                tiers,
                speeds: [
                    ("fast", Speed::Fast),
                    ("flex", Speed::Flex),
                    ("ultrafast", Speed::Ultrafast),
                ]
                .into_iter()
                .filter_map(|(name, speed)| Some((speed, listed.speeds.get(name)?)))
                .map(|(speed, rates)| Some((speed, Rates::of(*rates)?)))
                .collect::<Option<_>>()?,
            })
        };

        Some(Prices(
            list.data
                .iter()
                .filter_map(|listed| Some((listed.id.as_str().into(), model(listed)?)))
                .collect(),
        ))
    }

    /// The price of one request in picodollars; `None` for a model that is not in the list.
    pub(super) fn cost(&self, model: &Name, speed: Speed, tokens: &Tokens) -> Option<u64> {
        let Name::Listed(id) = model else {
            return None;
        };
        let model = self.0.get(id)?;
        let prompt = tokens.prompt();
        // The list has no price for both at once. A long prompt goes first: it is the maker's rule for the whole request, and
        // a speed with no price of its own is billed like the standard one.
        let tier = model.tiers.iter().rev().find(|(above, _)| prompt > *above);
        let own_speed = || {
            model
                .speeds
                .iter()
                .find_map(|(at, r)| (*at == speed).then_some(r))
        };
        let rates = tier
            .map(|(_, rates)| rates)
            .or_else(own_speed)
            .unwrap_or(&model.rates);

        Some(rates.cost(tokens))
    }

    /// What a row calls the model a log calls `log`. It is looked up as it is, then without what is put around an id, one after the
    /// other: the mark of the long context (`[1m]`), a cloud's region and maker (`us.anthropic.`) and version (`-v1:0`), and the date
    /// of the release (`-20250929`, `@20250929`). Never by a name that only looks alike.
    pub(super) fn name(&self, log: Option<&str>) -> Name {
        const REGIONS: [&str; 8] = [
            "us.", "us-gov.", "eu.", "apac.", "global.", "jp.", "au.", "ca.",
        ];

        let Some(log) = log.map(str::trim).filter(|log| !log.is_empty()) else {
            return Name::Unknown;
        };
        let unmarked = log.strip_suffix("[1m]").unwrap_or(log);
        let global = REGIONS
            .iter()
            .find_map(|region| unmarked.strip_prefix(region))
            .unwrap_or(unmarked);
        let bare = global.strip_prefix("anthropic.").unwrap_or(unmarked);
        let unversioned = without_version(bare).unwrap_or(bare);
        let undated = without_date(unversioned).unwrap_or(unversioned);

        [log, unmarked, bare, unversioned, undated]
            .into_iter()
            .find_map(|name| self.0.get_key_value(name))
            .map_or(Name::Other, |(id, _)| Name::Listed(id.clone()))
    }
}

/// `claude-a` of `claude-a-v1:0` and `claude-a-v2`.
fn without_version(name: &str) -> Option<&str> {
    let (name, version) = name.rsplit_once("-v")?;
    let number = |text: &str| !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit());

    version.split(':').all(number).then_some(name)
}

/// `claude-a` of `claude-a-20250929` and `claude-a@20250929`.
fn without_date(name: &str) -> Option<&str> {
    let (name, date) = name.rsplit_once(['-', '@'])?;

    (date.len() == 8 && date.starts_with("20") && date.bytes().all(|byte| byte.is_ascii_digit()))
        .then_some(name)
}

#[cfg(test)]
mod tests {
    use super::super::tests::{PICO, PRICES};
    use super::*;

    fn cost(model: &str, tokens: Tokens) -> Option<u64> {
        let prices = Prices::parse(PRICES).unwrap();

        prices.cost(&prices.name(Some(model)), Speed::Standard, &tokens)
    }

    fn name(log: Option<&str>) -> String {
        Prices::parse(PRICES).unwrap().name(log).to_string()
    }

    #[test]
    fn every_kind_of_token_has_its_price_and_a_missing_cache_price_is_the_inputs() {
        let tokens = Tokens {
            input: 1,
            cache_read: 10,
            cache_write_5m: 100,
            cache_write_1h: 1_000,
            output: 10_000,
            // A part of the output, so not paid again.
            thinking: 9_000,
        };

        assert_eq!(
            cost("claude-a", tokens),
            Some((10 + 10 + 1_250 + 20_000 + 500_000) * PICO)
        );
        assert_eq!(cost("claude-b", tokens), Some((1_111 * 2 + 80_000) * PICO));
    }

    #[test]
    fn a_long_prompt_pays_its_tier_for_the_whole_request() {
        let prompt = |input, cache_read| Tokens {
            input,
            cache_read,
            output: 10,
            ..Tokens::default()
        };

        assert_eq!(cost("gpt-a", prompt(1_000, 0)), Some((4_000 + 160) * PICO));
        // 1,001 with the cached ones.
        assert_eq!(
            cost("gpt-a", prompt(1, 1_000)),
            Some((8 + 800 + 240) * PICO)
        );
    }

    #[test]
    fn a_model_is_found_without_what_is_put_around_its_id_and_gets_the_lists_name() {
        for known in [
            "claude-a",
            " claude-a ",
            "claude-a-20250929",
            "claude-a@20250929",
            "claude-a[1m]",
            "claude-a-20250929[1m]",
            "anthropic.claude-a",
            "us.anthropic.claude-a-20250929-v1:0",
            "eu.anthropic.claude-a-v2",
            "apac.anthropic.claude-a-20250929-v1:0[1m]",
            "global.anthropic.claude-a-v1:0",
        ] {
            assert_eq!(name(Some(known)), "claude-a", "{known}");
        }
    }

    #[test]
    fn any_other_name_stays_on_the_computer() {
        for private in [
            "10.0.0.5:8080",
            "build-box.corp.example.com:4000",
            "build-box.anthropic.claude-a",
            "ft:gpt-a:acme-corp:payroll:abc123",
            "payroll-draft.gguf",
            "/Users/someone/models/a.gguf",
            "arn:aws:bedrock:eu-west-1:123456789012:inference-profile/us.anthropic.claude-a",
            "claude",
            "claude-a-1",
            "claude-a-latest",
            "claude-a-payroll-v1:0",
            "claude-a-v1:payroll",
            "claude-a-2025092",
            "Claude-a",
            "us.claude-a",
        ] {
            assert_eq!(name(Some(private)), "other", "{private}");
        }

        assert_eq!(
            (name(None), name(Some(" "))),
            ("unknown".into(), "unknown".into())
        );
        assert_eq!(Prices::default().name(Some("claude-a")), Name::Other);
    }

    #[test]
    fn a_list_that_is_not_one_is_refused_and_an_impossible_price_leaves_the_model_out() {
        assert!(Prices::parse("<html>").is_none());
        assert!(Prices::parse(r#"{ "error": { "code": "PRICES_UNAVAILABLE" } }"#).is_none());

        let list =
            r#"{ "data": [{ "id": "a", "input_per_million": -1, "output_per_million": 1 }] }"#;
        let prices = Prices::parse(list).unwrap();

        assert_eq!(prices.name(Some("a")), Name::Other);
    }

    #[test]
    fn a_huge_count_does_not_overflow() {
        let most = Tokens {
            input: u64::MAX,
            ..Tokens::default()
        };

        assert_eq!(cost("claude-a", most), Some(u64::MAX));
    }
}
