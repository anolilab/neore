//! The model catalog: the context window and the price of the models the agent may be pointed at, read from
//! `model-catalog.json` (next to `Cargo.toml`), which is compiled in, so a host, a computer and a server all carry the same
//! one and nothing is read at run time. The file is a snapshot of the gateway's model list (`GET /v1/models`: windows and
//! prices from models.dev) made by `pnpm --filter @neore/desktop catalog:snapshot`; no test compares it with the live list,
//! because the prices behind it change daily. Only arm `s3a` reads it (`Config::catalog`, applied in `session.rs`), after the
//! provider's own list and an explicit `NEORE_AGENT_CONTEXT` / `NEORE_AGENT_PRICE` / `NEORE_AGENT_CACHE_PRICE` (a window
//! named so goes before the provider's own figure as well, `session.rs#window`): a model it
//! does not list runs with the agent's default window and no price, so no cost line is made up.

use std::collections::HashSet;
use std::sync::{Arc, OnceLock};

use serde::Deserialize;

use super::provider::CachePrice;

const FILE: &str = include_str!("../../model-catalog.json");

/// The smallest context window an entry may state: below it the entry is a typing mistake, not a model.
const MIN_WINDOW: u64 = 1_000;

/// Models this build's own tests expect the catalog to list. The agent has no default model (it takes the typed one or its
/// provider's list), so this pin is the build's own, not a list from anywhere else.
#[cfg(test)]
pub(super) const NAMED_MODELS: [&str; 2] = ["claude-sonnet-5-6", "gpt-4.1"];

/// The file: only the fields the agent reads (the gateway's own names, so S5 reads the live list in the same shape).
#[derive(Deserialize)]
struct File {
    schema: u32,
    #[serde(rename = "generatedAt")]
    generated_at: String,
    models: Vec<Model>,
}

#[derive(Deserialize)]
struct Model {
    id: String,
    #[serde(rename = "modelApiId")]
    model_api_id: Option<String>,
    context_window: u64,
    pricing: Option<Pricing>,
}

#[derive(Deserialize)]
struct Pricing {
    input_per_million: f64,
    output_per_million: f64,
    cached_input_per_million: Option<f64>,
    /// What a token written to the provider's prompt cache costs; a file made before this was known has none.
    cache_write_per_million: Option<f64>,
}

impl Model {
    /// The one rule for an entry (`apps/desktop/src/acp/model-catalog.ts` states the same): a window of at least
    /// [`MIN_WINDOW`] tokens, and a price only when both its halves are above zero (a zero or half a price is a gap in the
    /// source, never a free model). A cache price of zero is a price: some providers charge nothing for a cached token.
    fn problem(&self) -> Option<String> {
        let positive = |value: f64| value.is_finite() && value > 0.0;
        let cache_price = |value: f64| value.is_finite() && value >= 0.0;

        if self.context_window < MIN_WINDOW {
            return Some(format!("{}: context_window is not a window", self.id));
        }

        match &self.pricing {
            Some(price)
                if !(positive(price.input_per_million)
                    && positive(price.output_per_million)
                    && price.cached_input_per_million.is_none_or(cache_price)
                    && price.cache_write_per_million.is_none_or(cache_price)) =>
            {
                Some(format!(
                    "{}: pricing needs both halves above zero and no cache price below it",
                    self.id
                ))
            }
            _ => None,
        }
    }
}

/// What the catalog knows of a model.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Known {
    /// The model's context window in tokens.
    pub context: u64,
    /// US dollars per token, input and output; `None` when the snapshot has no price (a seed, or a model models.dev does
    /// not price).
    pub price: Option<(f64, f64)>,
    /// What the provider's prompt cache costs, each half only where the snapshot has it.
    pub cache_price: CachePrice,
}

struct Entry {
    /// The id and the provider's id, as written, in lower case.
    exact: Vec<String>,
    /// The same without the provider prefix and the release date (see [`key`]).
    keys: Vec<String>,
    known: Known,
}

#[derive(Default)]
pub struct Catalog {
    date: String,
    entries: Vec<Entry>,
}

/// The names a model goes by, compared with one another: no provider prefix, lower case, dots as dashes, and no trailing
/// date (`anthropic/claude-sonnet-4.5` and `claude-sonnet-4-5-20250929` are one model).
fn key(name: &str) -> String {
    let base = name
        .rsplit('/')
        .next()
        .unwrap_or(name)
        .to_lowercase()
        .replace('.', "-");
    let parts: Vec<&str> = base.split('-').collect();
    let digits = |part: &str, length: usize| {
        part.len() == length && part.bytes().all(|b| b.is_ascii_digit())
    };
    let [.., last] = parts.as_slice() else {
        return base;
    };

    // `-20250929` (Anthropic) or `-2025-04-14` (OpenAI) at the end names a release of the model, not another model.
    if parts.len() >= 4
        && digits(parts[parts.len() - 3], 4)
        && digits(parts[parts.len() - 2], 2)
        && digits(last, 2)
    {
        parts[..parts.len() - 3].join("-")
    } else if parts.len() >= 2 && digits(last, 8) {
        parts[..parts.len() - 1].join("-")
    } else {
        base
    }
}

impl Catalog {
    /// The catalog this build carries. The file is checked by a test, so a file that does not parse is a failed build; if one
    /// ever ships, the agent says so on standard error and knows no window and no price (as for any model it does not list).
    pub fn bundled() -> Arc<Catalog> {
        static BUNDLED: OnceLock<Arc<Catalog>> = OnceLock::new();

        Arc::clone(BUNDLED.get_or_init(|| {
            Arc::new(Catalog::parse(FILE).unwrap_or_else(|reason| {
                eprintln!("neore-host agent: the model catalog is unusable ({reason}); no model has a window or a price from it");

                Catalog::default()
            }))
        }))
    }

    /// A catalog from the text of a file; any entry that breaks the rule of [`Model::problem`], or a repeated id, refuses
    /// the whole file (nothing is skipped).
    pub fn parse(text: &str) -> Result<Catalog, String> {
        let file: File = serde_json::from_str(text).map_err(|error| error.to_string())?;

        if file.schema != 1 {
            return Err("the catalog's schema is not 1".into());
        }

        let mut seen = HashSet::new();

        if let Some(id) = file.models.iter().find(|model| !seen.insert(&model.id)) {
            return Err(format!("{}: listed twice", id.id));
        }

        if let Some(problem) = file.models.iter().find_map(Model::problem) {
            return Err(problem);
        }

        let entries = file
            .models
            .iter()
            .map(|model| {
                let names: Vec<&str> = [Some(model.id.as_str()), model.model_api_id.as_deref()]
                    .into_iter()
                    .flatten()
                    .collect();
                let price = model.pricing.as_ref().map(|price| {
                    (
                        price.input_per_million / 1e6,
                        price.output_per_million / 1e6,
                    )
                });
                let cache_price = model
                    .pricing
                    .as_ref()
                    .map(|price| CachePrice {
                        read: price.cached_input_per_million.map(|read| read / 1e6),
                        write: price.cache_write_per_million.map(|write| write / 1e6),
                    })
                    .unwrap_or_default();

                Entry {
                    exact: names.iter().map(|name| name.to_lowercase()).collect(),
                    keys: names.iter().map(|name| key(name)).collect(),
                    known: Known {
                        context: model.context_window,
                        price,
                        cache_price,
                    },
                }
            })
            .collect();

        Ok(Catalog {
            date: file.generated_at,
            entries,
        })
    }

    /// What the catalog knows of a typed or listed model id. An id written as the catalog writes it (the gateway's, or the
    /// provider's) is that entry. Otherwise the name is compared without its provider prefix and release date, and when
    /// several entries answer to it (`gpt-oss-20b` on two providers) the model is not known: the smallest window of them,
    /// and no price, so a run never claims more room or a cost it cannot tell.
    pub fn find(&self, model: &str) -> Option<Known> {
        let exact = model.to_lowercase();

        if let Some(entry) = self
            .entries
            .iter()
            .find(|entry| entry.exact.contains(&exact))
        {
            return Some(entry.known);
        }

        let wanted = key(model);
        let mut named = self
            .entries
            .iter()
            .filter(|entry| entry.keys.contains(&wanted))
            .map(|entry| entry.known);
        let first = named.next()?;

        Some(match named.next() {
            None => first,
            Some(second) => Known {
                context: named
                    .map(|known| known.context)
                    .chain([first.context, second.context])
                    .min()
                    .unwrap_or(first.context),
                price: None,
                cache_price: CachePrice::default(),
            },
        })
    }

    /// The day the snapshot was made (`YYYY-MM-DD`), for the key notice (S1d); empty for a catalog that has none.
    pub fn date(&self) -> &str {
        &self.date
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.entries.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_file_this_build_carries_parses_whole_and_lists_the_named_models() {
        let file: serde_json::Value = serde_json::from_str(FILE).unwrap();
        let catalog = Catalog::parse(FILE).expect("the compiled-in catalog is a catalog");

        // Nothing is skipped: every entry of the file is an entry here.
        assert_eq!(catalog.len(), file["models"].as_array().unwrap().len());
        assert_eq!(catalog.date(), file["generatedAt"].as_str().unwrap());
        assert!(catalog.len() > 0);

        for named in NAMED_MODELS {
            assert!(
                catalog.find(named).is_some(),
                "{named} is not in the catalog"
            );
        }

        // A seed says so and holds no price (the desktop's test checks the same of the file as written).
        if file["seed"] == true {
            assert!(file["models"]
                .as_array()
                .unwrap()
                .iter()
                .all(|model| model["pricing"].is_null()));
        }
    }

    const TWO: &str = r#"{"schema":1,"generatedAt":"2026-01-02","models":[
        {"id":"anthropic/claude-sonnet-4.5","modelApiId":"anthropic/claude-sonnet-4.5","context_window":200000,
         "pricing":{"input_per_million":3,"output_per_million":15,"cached_input_per_million":0.3,"cache_write_per_million":3.75}},
        {"id":"openai/gpt-4.1","provider":"openrouter","modelApiId":"openai/gpt-4.1","context_window":1047576}]}"#;

    #[test]
    fn a_model_is_found_by_any_name_it_goes_by_and_only_by_its_own() {
        let catalog = Catalog::parse(TWO).unwrap();

        for name in [
            "anthropic/claude-sonnet-4.5",
            "claude-sonnet-4-5",
            "Claude-Sonnet-4.5",
            "claude-sonnet-4-5-20250929",
        ] {
            let found = catalog.find(name).unwrap_or_else(|| panic!("{name}"));

            assert_eq!(found.context, 200_000);
            assert_eq!(
                found.price,
                Some((3.0 / 1e6, 15.0 / 1e6)),
                "per token, from per million"
            );
            assert_eq!(
                found.cache_price,
                CachePrice {
                    read: Some(0.3 / 1e6),
                    write: Some(3.75 / 1e6)
                }
            );
        }

        assert_eq!(
            catalog.find("gpt-4.1").unwrap().price,
            None,
            "a model with no price has none"
        );
        assert_eq!(
            catalog.find("gpt-4.1").unwrap().cache_price,
            CachePrice::default()
        );
        assert!(
            catalog.find("claude-sonnet-4").is_none(),
            "a different model is not matched by a prefix"
        );
        assert!(catalog.find("claude-sonnet-4-5-thinking").is_none());
        assert!(catalog.find("scripted").is_none());
    }

    #[test]
    fn a_name_two_models_answer_to_is_not_known_but_the_full_id_still_is() {
        let catalog = Catalog::parse(
            r#"{"schema":1,"generatedAt":"2026-01-02","models":[
            {"id":"openai/gpt-oss-20b","modelApiId":"openai/gpt-oss-20b","context_window":131072,
             "pricing":{"input_per_million":1,"output_per_million":2}},
            {"id":"groq/gpt-oss-20b","modelApiId":"openai/gpt-oss-20b-groq","context_window":65536,
             "pricing":{"input_per_million":5,"output_per_million":6}},
            {"id":"cf/gpt-oss-20b","context_window":99000}]}"#,
        )
        .unwrap();

        // The bare name is ambiguous: the smallest window, and no price.
        let bare = catalog.find("gpt-oss-20b").unwrap();

        assert_eq!((bare.context, bare.price), (65_536, None));
        assert_eq!(bare.cache_price, CachePrice::default());
        // The id as the gateway writes it is one model, whatever its bare name is shared with.
        assert_eq!(catalog.find("openai/gpt-oss-20b").unwrap().context, 131_072);
        assert_eq!(
            catalog.find("groq/gpt-oss-20b").unwrap().price,
            Some((5.0 / 1e6, 6.0 / 1e6))
        );
    }

    #[test]
    fn an_entry_that_breaks_the_rule_refuses_the_whole_file_and_nothing_is_skipped() {
        let with = |entry: &str| {
            format!(
                r#"{{"schema":1,"generatedAt":"2026-01-02","models":[{{"id":"a/ok","context_window":2000}},{entry}]}}"#
            )
        };

        assert!(Catalog::parse(&with(r#"{"id":"a/b","context_window":2000}"#)).is_ok());
        // A file from before the cache-write price was known.
        assert!(Catalog::parse(&with(
            r#"{"id":"a/b","context_window":2000,"pricing":{"input_per_million":1,"output_per_million":2,"cached_input_per_million":0.1}}"#
        ))
        .is_ok());

        let free = Catalog::parse(&with(
            r#"{"id":"a/b","context_window":2000,"pricing":{"input_per_million":1,"output_per_million":2,"cached_input_per_million":0,"cache_write_per_million":0}}"#,
        ))
        .unwrap();

        assert_eq!(
            free.find("a/b").unwrap().cache_price,
            CachePrice {
                read: Some(0.0),
                write: Some(0.0)
            }
        );

        for bad in [
            r#"{"id":"a/b","context_window":5}"#,
            r#"{"id":"a/b","context_window":2000,"pricing":{"input_per_million":0,"output_per_million":0}}"#,
            r#"{"id":"a/b","context_window":2000,"pricing":{"input_per_million":1,"output_per_million":2,"cached_input_per_million":-1}}"#,
            r#"{"id":"a/b","context_window":2000,"pricing":{"input_per_million":1,"output_per_million":2,"cache_write_per_million":-1}}"#,
            r#"{"id":"a/b","context_window":2000,"pricing":{"input_per_million":1}}"#,
            r#"{"id":"a/ok","context_window":2000}"#,
            r#"{"context_window":2000}"#,
        ] {
            assert!(Catalog::parse(&with(bad)).is_err(), "{bad}");
        }

        assert!(Catalog::parse("{").is_err());
        assert!(Catalog::parse(r#"{"schema":2,"generatedAt":"x","models":[]}"#).is_err());
        assert!(Catalog::default().find("anything").is_none());
    }
}
