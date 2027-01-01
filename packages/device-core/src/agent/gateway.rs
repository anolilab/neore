//! The gateway as a model route: Neore's own gateway, reached with the token a mint gave this session.
//!
//! The route exists only when all three hold: the person asked for it (`NEORE_MODEL_ROUTE=gateway`, an ordinary variable), a
//! token came on the first line of standard input (never read from the environment: [`Vars::line_secret`]), and the policy
//! names the gateway's address (the starter's, never a variable's or a folder's). Anything less and the agent offers no
//! gateway route and keeps to the person's own keys.
//!
//! A token has a budget and an expiry and is revoked when the session ends. What the gateway answers decides what happens:
//! a 401 or 403 means the token is no longer good (revoked, expired, out of scope), so the route is over for this session
//! and no later call is sent with it; a 402 means this call's worst case does not fit the budget now, so only this turn
//! fails; a 400 from its guardrail means the text will be refused whenever it is sent, so the turn that held it leaves the
//! conversation (`acp/turn.rs`). The agent does not move a conversation to another provider (a model id means something only
//! to the provider that listed it); the person picks one of their own keys' models to go on.

use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};

use serde_json::Value;

use super::openai::OpenAi;
use super::provider::{
    fetch_models, http_agent, CachePrice, Completion, Delta, Limits, ModelInfo, Provider,
    ProviderError, Request,
};
use super::secrets::Vars;
use crate::agent_policy::{asks_for_gateway, MODEL_ROUTE_NAME};

/// What a turn says when the route has ended. No value of the token is in it.
pub const ENDED: &str =
    "the gateway route has ended for this session (its token expired or was revoked); \
choose a model of your own key to go on, if you set one";

/// What a turn says when the gateway could not take this one call. The route is still open.
const NOT_COVERED: &str = "the gateway did not take this call: the session's budget does not cover it (a call is held at the most it could cost before it runs); \
a shorter conversation or a cheaper model may pass";

/// The `error.code`s of the gateway's guardrail, and what to tell the person for each.
const INJECTION: (&str, &str) = (
    "prompt_injection_detected",
    "its guardrail took the text for a prompt injection (an instruction aimed at the model, such as a new role or a system tag)",
);
const PERSONAL_DATA: (&str, &str) = (
    "pii_detected",
    "its guardrail found personal data in the text",
);

/// The most models the gateway's list adds to the session's list (which holds 100 in all).
const MODELS_MAX: usize = 50;

/// Whether the person asked for the gateway route. Not enough on its own: see the module's list.
pub fn requested(vars: &Vars) -> bool {
    vars.get(MODEL_ROUTE_NAME)
        .is_some_and(|value| asks_for_gateway(&value))
}

pub struct Gateway {
    inner: OpenAi,
    base: String,
    limits: Limits,
    ended: AtomicBool,
}

impl Gateway {
    /// The route to `origin` (an address the policy parser already judged) with `token`.
    pub fn new(origin: &str, token: String, limits: Limits) -> Result<Gateway, String> {
        let base = format!("{origin}/v1");

        Ok(Gateway {
            inner: OpenAi::new(&base, Some(token), limits)?,
            base,
            limits,
            ended: AtomicBool::new(false),
        })
    }

    fn has_ended(&self) -> bool {
        self.ended.load(Ordering::SeqCst)
    }

    /// What a refusal of the gateway means for this turn and for the route.
    fn judged(&self, error: ProviderError) -> ProviderError {
        if let ProviderError::Refused {
            status: 400,
            code: Some(code),
            ..
        } = &error
        {
            if let Some((_, why)) = [INJECTION, PERSONAL_DATA]
                .iter()
                .find(|(known, _)| known == code)
            {
                return ProviderError::Blocked(format!(
                    "the gateway refused the text of this prompt: {why}. Rewrite the prompt; it, and what this turn had done, \
                     was taken out of the conversation"
                ));
            }
        }

        match error {
            ProviderError::Refused {
                status: 401 | 403, ..
            } => {
                self.ended.store(true, Ordering::SeqCst);

                ProviderError::Fatal(ENDED.into())
            }
            ProviderError::Refused { status: 402, .. } => ProviderError::Fatal(NOT_COVERED.into()),
            other => other,
        }
    }
}

/// How early a model is listed: the better the gateway's own tier, the earlier.
fn tier_rank(model: &Value) -> u8 {
    match model.get("tier").and_then(Value::as_str) {
        Some("frontier") => 0,
        Some("high-quality") => 1,
        Some("medium") => 2,
        Some("fast") => 3,
        Some("budget") => 4,
        _ => 5,
    }
}

/// One entry of the gateway's catalogue: the id, the context window, and the prices, which the catalogue gives per million
/// tokens and every provider here reports in dollars per token. A model it marks legacy is left out.
fn entry(model: &Value) -> Option<ModelInfo> {
    let id = model.get("id")?.as_str()?;

    if model.get("legacy").and_then(Value::as_bool) == Some(true) {
        return None;
    }

    let per_token = |key: &str| {
        model
            .pointer(&format!("/pricing/{key}"))
            .and_then(Value::as_f64)
            .filter(|value| value.is_finite() && *value >= 0.0)
            .map(|value| value / 1_000_000.0)
    };

    Some(ModelInfo {
        id: id.into(),
        name: model
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or(id)
            .into(),
        context: model.get("context_window").and_then(Value::as_u64),
        price: per_token("input_per_million").zip(per_token("output_per_million")),
        cache_price: CachePrice {
            read: per_token("cached_input_per_million"),
            write: per_token("cache_write_per_million"),
        },
    })
}

/// The models a session is offered, in the order it is offered them, whatever order the gateway listed them in: only priced
/// ones (a budgeted key is refused an unpriced model), best tier first and then by id, so the first is the same every time and a
/// good model is not cut by the share of the list the gateway may take.
fn offered(mut ranked: Vec<(u8, ModelInfo)>) -> Vec<ModelInfo> {
    ranked.retain(|(_, model)| model.price.is_some());
    ranked.sort_by(|(a, first), (b, second)| a.cmp(b).then_with(|| first.id.cmp(&second.id)));
    ranked.truncate(MODELS_MAX);
    ranked.into_iter().map(|(_, model)| model).collect()
}

impl Provider for Gateway {
    fn name(&self) -> &'static str {
        "gateway"
    }

    fn stream(
        &self,
        request: &Request,
        abort: &AtomicBool,
        emit: &mut dyn FnMut(Delta),
    ) -> Result<Completion, ProviderError> {
        if self.has_ended() {
            return Err(ProviderError::Fatal(ENDED.into()));
        }

        self.inner
            .stream(request, abort, emit)
            .map_err(|error| self.judged(error))
    }

    /// The gateway's public catalogue (no key goes with the question): enabled text models that call tools.
    fn list_models(&self) -> Result<Vec<ModelInfo>, String> {
        if self.has_ended() {
            return Err("the gateway route has ended".into());
        }

        let tiers = RefCell::new(HashMap::new());
        let list = fetch_models(
            &http_agent(self.limits),
            &format!("{}/models?mode=text&tools=true&enabled=true", self.base),
            &[],
            |model| {
                let info = entry(model)?;

                tiers.borrow_mut().insert(info.id.clone(), tier_rank(model));

                Some(info)
            },
        )?;
        let tiers = tiers.into_inner();

        Ok(offered(
            list.into_iter()
                .map(|info| (tiers.get(&info.id).copied().unwrap_or(5), info))
                .collect(),
        ))
    }

    /// The gateway does not forward a reasoning effort, so the picker does not offer one.
    fn has_effort(&self) -> bool {
        false
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn route() -> Gateway {
        Gateway::new(
            "https://gateway.example",
            "gk_test_planted".into(),
            Limits {
                connect: std::time::Duration::from_secs(1),
                read: std::time::Duration::from_secs(1),
                total: std::time::Duration::from_secs(1),
            },
        )
        .unwrap()
    }

    fn refused(status: u16, code: Option<&str>, message: &str) -> ProviderError {
        ProviderError::Refused {
            status,
            code: code.map(str::to_owned),
            message: message.into(),
        }
    }

    #[test]
    fn a_401_or_a_403_ends_the_route_and_nothing_else_does() {
        for status in [401, 403] {
            let gateway = route();

            assert!(
                matches!(gateway.judged(refused(status, None, "no")), ProviderError::Fatal(text) if text == ENDED),
            );
            assert!(gateway.has_ended(), "{status}");
        }

        for error in [
            refused(402, None, "no"),
            refused(400, None, "bad"),
            refused(404, None, "gone"),
            // Words that look like a status are only words: the status is the data.
            refused(400, None, "the provider refused the key (HTTP 403)"),
            ProviderError::Fatal("the provider refused the key (HTTP 401)".into()),
            ProviderError::Transient("(HTTP 403)".into()),
        ] {
            let gateway = route();

            gateway.judged(error);

            assert!(!gateway.has_ended());
        }
    }

    #[test]
    fn a_402_fails_the_call_and_names_the_budget() {
        let gateway = route();

        assert!(
            matches!(gateway.judged(refused(402, None, "no")), ProviderError::Fatal(text) if text.contains("budget does not cover"))
        );
        assert!(!gateway.has_ended());
    }

    #[test]
    fn the_guardrails_refusal_is_a_blocked_prompt_and_any_other_400_is_not() {
        for (code, word) in [
            ("prompt_injection_detected", "prompt injection"),
            ("pii_detected", "personal data"),
        ] {
            let error = route().judged(refused(400, Some(code), "Request blocked"));

            assert!(
                matches!(&error, ProviderError::Blocked(text) if text.contains(word) && text.contains("Rewrite")),
                "{error:?}"
            );
        }

        assert!(matches!(
            route().judged(refused(400, Some("invalid_request"), "x")),
            ProviderError::Refused { status: 400, .. }
        ));
        // The same code on another status is not the guardrail.
        assert!(matches!(
            route().judged(refused(403, Some("pii_detected"), "x")),
            ProviderError::Fatal(_)
        ));
    }

    #[test]
    fn a_catalogue_entry_gives_prices_per_token_and_leaves_legacy_models_out() {
        let found = entry(&json!({
            "id": "m1", "name": "Model one", "context_window": 200000,
            "pricing": { "input_per_million": 3.0, "output_per_million": 15.0 },
        }))
        .unwrap();

        assert_eq!(found.id, "m1");
        assert_eq!(found.context, Some(200_000));
        assert_eq!(found.price, Some((0.000003, 0.000015)));
        assert_eq!(found.cache_price, CachePrice::default());

        // Each cache price is taken where the list has it, and one alone is no price for the other.
        let cached = |pricing: Value| {
            entry(&json!({ "id": "m1", "pricing": pricing }))
                .unwrap()
                .cache_price
        };

        assert_eq!(
            cached(json!({ "cached_input_per_million": 0, "cache_write_per_million": 3.75 })),
            CachePrice {
                read: Some(0.0),
                write: Some(0.00000375)
            }
        );
        assert_eq!(
            cached(json!({ "cached_input_per_million": 0.5 })),
            CachePrice {
                read: Some(0.0000005),
                write: None
            }
        );
        // No price is no price, never zero: a cost would otherwise read as free.
        assert_eq!(entry(&json!({ "id": "m2" })).unwrap().price, None);
        assert!(entry(&json!({ "name": "no id" })).is_none());
        assert!(entry(&json!({ "id": "old", "legacy": true })).is_none());
    }

    #[test]
    fn the_list_is_best_tier_first_then_by_id_priced_only_and_cut_to_its_share() {
        let priced = |id: &str| ModelInfo {
            id: id.into(),
            name: id.into(),
            context: None,
            price: Some((1.0, 2.0)),
            cache_price: CachePrice::default(),
        };
        let mut ranked = vec![
            (4, priced("a-budget")),
            (0, priced("z-frontier")),
            (0, priced("b-frontier")),
            (
                0,
                ModelInfo {
                    price: None,
                    ..priced("unpriced")
                },
            ),
            (1, priced("c-high")),
        ];

        // Many cheap models first in the gateway's own order, then the good one last of all.
        ranked.extend((0..80).map(|n| (3, priced(&format!("fast-{n:02}")))));
        ranked.push((0, priced("m-frontier-late")));

        let list = offered(ranked);
        let ids: Vec<&str> = list.iter().map(|model| model.id.as_str()).collect();

        assert_eq!(
            &ids[..5],
            [
                "b-frontier",
                "m-frontier-late",
                "z-frontier",
                "c-high",
                "fast-00"
            ]
        );
        assert_eq!(ids.len(), MODELS_MAX);
        assert!(!ids.contains(&"unpriced") && !ids.contains(&"a-budget"));
    }
}
