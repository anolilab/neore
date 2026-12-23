//! The gateway route of the first-party agent: the variables that choose it, the one check of the address a token may be
//! sent to, and the minted token a starter hands the agent.

use crate::origin;

/// The variable the person sets, like any other, to ask for the gateway as the agent's model route. It is a setting, not
/// a secret: it stays in the agent's environment. Setting it gives the agent no route by itself; a minted token does.
pub const MODEL_ROUTE_NAME: &str = "NEORE_MODEL_ROUTE";

/// The value of [`MODEL_ROUTE_NAME`] that asks for the gateway.
pub const MODEL_ROUTE_GATEWAY: &str = "gateway";

/// The name the minted gateway token has on the first line of the agent's standard input. It ends in `_TOKEN`, so
/// [`is_secret_name`](super::is_secret_name) covers it, and it is the only name a starter writes from a mint: a variable the person set under this
/// name is dropped by [`prepare`](super::prepare) (a token is a mint's, never the person's), in any letter case.
pub const GATEWAY_TOKEN_NAME: &str = "NEORE_GATEWAY_TOKEN";

/// The longest gateway token a starter accepts (a real one is about 50 characters).
const MAX_GATEWAY_TOKEN_BYTES: usize = 512;
const MAX_GATEWAY_URL_BYTES: usize = 200;

/// Whether a value of [`MODEL_ROUTE_NAME`] asks for the gateway (any letter case, trimmed). The one reading of it: the
/// starters judge the agent's variables with it and the agent judges its own.
pub fn asks_for_gateway(value: &str) -> bool {
    value.trim().eq_ignore_ascii_case(MODEL_ROUTE_GATEWAY)
}

/// The one rule of the gateway route for every starter, with the one refusal. Whether the route is chosen for a start of
/// `first_party` agent with `env`: it is Neore's own agent and the person asked. A token (`gateway`) is for that case alone
/// and for a start in a folder, never a probe: anything else is refused, never ignored, so a token cannot end up with an
/// agent that was not meant to have it. Names no value.
pub fn check_gateway_start(
    first_party: bool,
    in_folder: bool,
    env: &std::collections::BTreeMap<String, String>,
    gateway: Option<&GatewayStart>,
) -> Result<bool, String> {
    let chosen = first_party
        && env
            .get(MODEL_ROUTE_NAME)
            .is_some_and(|value| asks_for_gateway(value));

    if gateway.is_some() && !(chosen && in_folder) {
        return Err(
            "a gateway token is only for Neore's own agent in a folder, on the gateway route"
                .into(),
        );
    }

    Ok(chosen)
}

/// The gateway's origin as the agent may send a token to it: `https://host[:port]`, or `http://` for this machine only
/// (a development gateway); no user name, path, query or fragment. The normalised origin comes back without a trailing
/// slash. Judged by every starter and again by the agent, so a token never goes to an address a person's variable, a
/// folder or the page chose: the address is the starter's (the desktop's build), carried in the policy and the start request.
pub fn check_gateway_url(raw: &str) -> Result<String, String> {
    let refuse = || "the gateway address is not an origin the agent may send a token to".to_owned();

    if raw.len() > MAX_GATEWAY_URL_BYTES {
        return Err(refuse());
    }

    let (secure, rest) = match (raw.strip_prefix("https://"), raw.strip_prefix("http://")) {
        (Some(rest), _) => (true, rest),
        (None, Some(rest)) => (false, rest),
        _ => return Err(refuse()),
    };
    let authority = rest.strip_suffix('/').unwrap_or(rest);

    if !authority
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ':' | '[' | ']'))
    {
        return Err(refuse());
    }

    let (host, _) = origin::host_and_port(authority).ok_or_else(refuse)?;

    if !secure && !origin::is_loopback_host(host) {
        return Err(refuse());
    }

    Ok(format!(
        "{}://{authority}",
        if secure { "https" } else { "http" }
    ))
}

/// A minted gateway token and the address it is for: what a starter hands the first-party agent when the person chose the
/// gateway route and the backend gave this session a token. Never printed, never serialised.
#[derive(Clone, PartialEq, Eq)]
pub struct GatewayStart {
    pub token: String,
    pub url: String,
}

impl std::fmt::Debug for GatewayStart {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GatewayStart")
            .field("token_bytes", &self.token.len())
            .finish()
    }
}

impl GatewayStart {
    /// Checks both parts, naming no value in a refusal.
    pub fn checked(token: &str, url: &str) -> Result<GatewayStart, String> {
        if token.len() < 8
            || token.len() > MAX_GATEWAY_TOKEN_BYTES
            || !token.bytes().all(|byte| byte.is_ascii_graphic())
        {
            return Err("the gateway token is not one the agent accepts".into());
        }

        Ok(GatewayStart {
            token: token.to_owned(),
            url: check_gateway_url(url)?,
        })
    }

    /// The token and the address of a start, both or neither (a start from an older desktop sends neither): one half alone
    /// is refused, naming no value.
    pub fn from_parts(
        token: Option<&str>,
        url: Option<&str>,
    ) -> Result<Option<GatewayStart>, String> {
        match (token, url) {
            (None, None) => Ok(None),
            (Some(token), Some(url)) => GatewayStart::checked(token, url).map(Some),
            _ => Err("a gateway token needs the gateway's address, and the address a token".into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_gateway_address_is_an_https_origin_or_this_machine() {
        for good in [
            "https://gateway.example",
            "https://gateway.example/",
            "https://gateway.example:8443",
            "http://localhost:8787",
            "http://127.0.0.1:8787/",
            "http://[::1]:8787",
        ] {
            let origin = check_gateway_url(good).unwrap();

            assert_eq!(origin, good.trim_end_matches('/'), "{good}");
        }

        for bad in [
            "",
            "gateway.example",
            "ftp://gateway.example",
            "http://gateway.example",
            "http://localhost.evil.example",
            "http://127.0.0.1.evil.example",
            "https://user:pw@gateway.example",
            "https://gateway.example/v1",
            "https://gateway.example?x=1",
            "https://gateway.example#x",
            "https://gateway example",
            "https://",
            "https://gateway.example\\evil.example",
            "http://[::1]evil.example",
            "http://[::1]:x",
            "http://[::1",
            "http://::1",
            "https://gateway.example:",
            "https://gateway.example:80:80",
            "https://gateway.example:123456",
            "https://[gateway].example",
            &format!("https://{}", "a".repeat(300)),
        ] {
            assert!(check_gateway_url(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_token_the_agent_would_not_accept_is_refused_whole() {
        for bad in [
            "",
            "short",
            "has space in it",
            "tab\there1",
            "new\nline11",
            "ünïcode-token",
            &"x".repeat(513),
        ] {
            let error = GatewayStart::checked(bad, "https://gateway.example").unwrap_err();

            assert!(!error.contains(bad) || bad.is_empty(), "{error}");
        }

        assert!(GatewayStart::checked("gk_test_planted", "https://gateway.example").is_ok());
        assert!(GatewayStart::checked("gk_test_planted", "http://gateway.example").is_err());
    }

    #[test]
    fn the_route_is_chosen_for_neores_own_agent_when_asked_and_a_token_needs_all_of_it() {
        let env = |route: Option<&str>| -> std::collections::BTreeMap<String, String> {
            route
                .map(|route| ("NEORE_MODEL_ROUTE".to_owned(), route.to_owned()))
                .into_iter()
                .collect()
        };
        let gateway = GatewayStart::checked("gk_test_planted", "https://gateway.example").unwrap();

        // The value: any letter case, trimmed; nothing else asks.
        for (route, chosen) in [
            (Some("gateway"), true),
            (Some(" Gateway "), true),
            (Some("direct"), false),
            (Some(""), false),
            (None, false),
        ] {
            assert_eq!(asks_for_gateway(route.unwrap_or("")), chosen, "{route:?}");
            assert_eq!(
                check_gateway_start(true, true, &env(route), None),
                Ok(chosen),
                "{route:?}"
            );
        }

        // Another agent has no route, whatever is set for it.
        assert_eq!(
            check_gateway_start(false, true, &env(Some("gateway")), None),
            Ok(false)
        );

        // A token: only Neore's own agent, in a folder, on the route; each of the three missing is a refusal.
        assert_eq!(
            check_gateway_start(true, true, &env(Some("gateway")), Some(&gateway)),
            Ok(true)
        );

        for (what, first_party, in_folder, route) in [
            ("another agent", false, true, Some("gateway")),
            ("a probe", true, false, Some("gateway")),
            ("the route not asked", true, true, None),
            ("another route", true, true, Some("direct")),
        ] {
            let error = check_gateway_start(first_party, in_folder, &env(route), Some(&gateway))
                .unwrap_err();

            assert!(!error.contains("gk_test"), "{what}: {error}");
        }
    }

    #[test]
    fn a_token_and_its_address_come_together_or_not_at_all() {
        assert_eq!(GatewayStart::from_parts(None, None), Ok(None));

        let both =
            GatewayStart::from_parts(Some("gk_test_planted"), Some("https://gateway.example/"))
                .unwrap()
                .unwrap();

        // The address comes back as the origin it was judged to be.
        assert_eq!(both.url, "https://gateway.example");

        for (token, url) in [
            (Some("gk_test_planted"), None),
            (None, Some("https://gateway.example")),
            (Some("short"), Some("https://gateway.example")),
            (Some("gk_test_planted"), Some("http://gateway.example")),
        ] {
            let error = GatewayStart::from_parts(token, url).unwrap_err();

            assert!(!error.contains("gk_test"), "{error}");
        }
    }
}
