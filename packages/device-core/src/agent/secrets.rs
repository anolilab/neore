//! The agent's keys: where they come from, how they are kept, and how they are kept out of what the model and the
//! records see.
//!
//! When the policy says `secrets: "stdin"` the starter writes the person's key variables and the gateway token as the
//! first line of standard input, one JSON object of names and values ([`read_preamble`]). The agent reads that line
//! before its ACP reader starts, keeps the values in memory only ([`Vars`]), and never writes the line anywhere: not to
//! a log, not to a recorded session, not to a session record. A tool's child never sees them (its environment is
//! cleared) and they are not in the agent's own environment, which is why a sandboxed tool cannot read them from there.
//!
//! [`Scrubber`] removes the held keys and tokens from a tool's result before the model sees it, and from whatever is
//! recorded. Which names carry a secret is decided by [`is_secret_name`]: the line may also carry settings (a model, a
//! price, an address), which are not secrets and are left in the text.

use std::collections::HashMap;
use std::io::{BufRead, Read};

use serde_json::Value;

/// The longest preamble: a handful of keys and a token.
const MAX_PREAMBLE_BYTES: u64 = crate::agent_policy::MAX_PREAMBLE_BYTES as u64;

/// The shortest value that is removed from text: shorter ones would also remove ordinary words.
const MIN_SECRET_CHARS: usize = 4;

/// Where the agent's settings come from: the preamble first, then its own environment. A key that the preamble holds is
/// never read from the environment; the environment is the fallback when the policy says nothing (a person's own launch).
#[derive(Default)]
pub struct Vars {
    held: HashMap<String, String>,
    /// The keys came on standard input, so the key variables are not read from the environment at all: a start that
    /// promised the line holds its keys there, and nothing in the environment stands in for one.
    from_line: bool,
}

// The rule is the one the starters use to move the variables onto the line (`agent_policy.rs`, ungated).
pub use crate::agent_policy::is_secret_name;

impl Vars {
    pub fn get(&self, name: &str) -> Option<String> {
        self.held
            .get(name)
            .cloned()
            .or_else(|| {
                (!(self.from_line && is_secret_name(name)))
                    .then(|| std::env::var(name).ok())
                    .flatten()
            })
            .filter(|value| !value.trim().is_empty())
    }

    /// A value that came on the first line of standard input and nowhere else: never the agent's environment, which a
    /// person's own launch may fill and which a tool of the same user could read. A name the line did not carry is `None`.
    pub fn line_secret(&self, name: &str) -> Option<String> {
        self.held
            .get(name)
            .filter(|value| !value.trim().is_empty())
            .cloned()
    }

    /// Every value the agent holds as a key or a token: those of the line, and the environment's key variables when
    /// the agent reads them from there.
    pub fn secret_values(&self) -> Vec<String> {
        let mut values: Vec<String> = self
            .held
            .iter()
            .filter(|(name, _)| is_secret_name(name))
            .map(|(_, value)| value.clone())
            .collect();

        for name in KEY_NAMES {
            if let Some(value) = self.get(name).filter(|_| !self.held.contains_key(*name)) {
                values.push(value);
            }
        }

        values
    }
}

/// The key variables the agent reads from its environment when the keys did not come on standard input. `neore code`
/// (`apps/cli/src/code/process.ts`, `PROVIDER_KEY_NAMES`) keeps a copy of this list: change both together.
const KEY_NAMES: &[&str] = &["ANTHROPIC_API_KEY", "OPENAI_API_KEY"];

/// The first line of `input`: one JSON object whose values are all strings. The line is consumed whatever it holds, and
/// no error quotes it. A start that promised a preamble and sent none (the first line is an ACP frame, so a value is not
/// a string) is refused; the caller then ends without reading another line.
pub fn read_preamble(input: &mut impl BufRead) -> Result<Vars, String> {
    let mut line = String::new();
    let read = input
        .by_ref()
        .take(MAX_PREAMBLE_BYTES)
        .read_line(&mut line)
        .map_err(|_| "the first line of standard input could not be read".to_owned())?;

    if read == 0 {
        return Err("standard input ended before the keys came".into());
    }

    if !line.ends_with('\n') {
        // Cut by the limit, or by the end of input in the middle of the line.
        return Err("the first line of standard input is not a complete line of keys".into());
    }

    let parsed = serde_json::from_str::<Value>(line.trim());

    // Gone from memory as soon as it is parsed.
    line.clear();

    let Ok(Value::Object(map)) = parsed else {
        return Err("the first line of standard input is not an object of keys".into());
    };
    let mut vars = HashMap::new();

    for (name, value) in map {
        let Value::String(value) = value else {
            return Err("the first line of standard input is not an object of keys".into());
        };

        vars.insert(name, value);
    }

    Ok(Vars {
        held: vars,
        from_line: true,
    })
}

/// Removes held secrets from text.
#[derive(Clone, Default)]
pub struct Scrubber(Vec<String>);

/// The least of a held value's end that is taken for it at the front of a tail whose start was dropped.
const MIN_FRAGMENT: usize = 4;

/// What replaces a secret.
pub(crate) const REMOVED: &str = "[secret removed]";

impl Scrubber {
    pub fn new(values: impl IntoIterator<Item = String>) -> Scrubber {
        let mut values: Vec<String> = values
            .into_iter()
            .filter(|value| value.chars().count() >= MIN_SECRET_CHARS)
            .collect();

        // The longest first, so a key that holds a shorter one is removed whole.
        values.sort_by_key(|value| std::cmp::Reverse(value.len()));
        values.dedup();

        Scrubber(values)
    }

    pub fn scrub(&self, text: &str) -> String {
        self.0.iter().fold(text.to_owned(), |text, secret| {
            if text.contains(secret.as_str()) {
                text.replace(secret.as_str(), REMOVED)
            } else {
                text
            }
        })
    }

    /// [`Scrubber::scrub`] for a text whose lines are counted afterwards: a held value with line breaks in it is replaced by the
    /// marker followed by as many line breaks, so the lines below it keep their numbers.
    pub(in crate::agent) fn scrub_keeping_lines(&self, text: &str) -> String {
        self.0.iter().fold(text.to_owned(), |text, secret| {
            if text.contains(secret.as_str()) {
                let marker = format!("{REMOVED}{}", "\n".repeat(secret.matches('\n').count()));

                text.replace(secret.as_str(), &marker)
            } else {
                text
            }
        })
    }

    /// The length in bytes of the longest value held (0 when there is none): how much output beyond a cut decides whether a
    /// secret straddles it.
    pub(in crate::agent) fn reach(&self) -> usize {
        self.0.first().map_or(0, String::len)
    }

    /// The largest `end` at or below the one asked for that no held value straddles: text cut there and scrubbed holds every
    /// value whole or not at all, so two reads that meet at the cut cannot each show half of a key. `text` must reach
    /// [`Scrubber::reach`] bytes past `end` where it has them.
    pub(in crate::agent) fn safe_end(&self, text: &[u8], mut end: usize) -> usize {
        loop {
            let before = end;

            for secret in &self.0 {
                let secret = secret.as_bytes();
                let from = end.saturating_sub(secret.len() - 1);
                let to = text.len().min(end + secret.len() - 1);

                if let Some(start) = text
                    .get(from..to)
                    .and_then(|window| window.windows(secret.len()).position(|part| part == secret))
                    .map(|found| from + found)
                    .filter(|start| *start < end)
                {
                    end = start;
                }
            }

            if end == before {
                return end;
            }
        }
    }

    /// `text`, which a cut ended (the capture limit of a command, the first MiB of a file), without what the cut may have left of a
    /// held value: the end of it that could be the start of one goes, and then a whole value that the first cut went into, so no
    /// scrub of what is left sees half a key it cannot match. `text` is not cut where it holds nothing of the kind.
    pub(in crate::agent) fn without_cut_value<'a>(&self, text: &'a str) -> &'a str {
        let bytes = text.as_bytes();
        let mut end = self.safe_end(bytes, bytes.len() - self.trailing_start(bytes));

        while !text.is_char_boundary(end) {
            end -= 1;
        }

        &text[..end]
    }

    /// How many leading bytes of `window` are the rest of a held value that began in `before`, the bytes just ahead of it: a
    /// read that starts inside a key must not show what is left of it.
    pub(in crate::agent) fn finish_len(&self, before: &[u8], window: &[u8]) -> usize {
        let mut skip = 0;

        for secret in self.0.iter().map(String::as_bytes) {
            for held in 1..secret.len() {
                let rest = &secret[held..];
                let shown = rest.len().min(window.len());

                if shown > 0
                    && before.ends_with(&secret[..held])
                    && window[..shown] == rest[..shown]
                {
                    skip = skip.max(shown);
                }
            }
        }

        skip
    }

    /// How many leading bytes of `window`, whose predecessors are not known, are the end of a held value: at least
    /// [`MIN_FRAGMENT`] bytes of it (a shorter match is as likely ordinary text as a key).
    pub(in crate::agent) fn leading_end(&self, window: &[u8]) -> usize {
        self.0
            .iter()
            .map(String::as_bytes)
            .flat_map(|secret| {
                (MIN_FRAGMENT..secret.len()).map(move |len| &secret[secret.len() - len..])
            })
            .filter(|end| window.starts_with(end))
            .map(<[u8]>::len)
            .max()
            .unwrap_or(0)
    }

    /// How many trailing bytes of `window` could be the start of a held value that is still being written: output that is
    /// not finished does not show them.
    pub(in crate::agent) fn trailing_start(&self, window: &[u8]) -> usize {
        self.0
            .iter()
            .map(String::as_bytes)
            .flat_map(|secret| (1..secret.len()).map(move |len| &secret[..len]))
            .filter(|start| window.ends_with(start))
            .map(<[u8]>::len)
            .max()
            .unwrap_or(0)
    }

    /// Scrubs every string inside a JSON value.
    pub fn scrub_json(&self, value: &Value) -> Value {
        match value {
            Value::String(text) => Value::String(self.scrub(text)),
            Value::Array(items) => {
                Value::Array(items.iter().map(|item| self.scrub_json(item)).collect())
            }
            Value::Object(map) => Value::Object(
                map.iter()
                    .map(|(key, value)| (key.clone(), self.scrub_json(value)))
                    .collect(),
            ),
            other => other.clone(),
        }
    }
}

/// Whether a path names a file that usually holds secrets: `.env*`, `*.pem` and other key files, `id_*`, `.npmrc`,
/// `.netrc`, and the credential files of the cloud tools. Judged on the text of the path, case-insensitively; the caller
/// asks about the path as written and about the real path it leads to, so a link named something harmless is caught.
///
/// This is the files view's list ([`crate::secret_names`]) and the agent's own, together: the agent asks about every name
/// either list has, and about the templates (`.env.example`) the view lists openly, but not about `.git`, which the view
/// keeps closed and the agent reads all the time (its edits to `.git/config` and `.git/hooks` are refused elsewhere).
pub fn looks_secret(path: &std::path::Path) -> bool {
    let listed = path.components().any(|part| {
        let part = part.as_os_str().to_string_lossy();

        !part.eq_ignore_ascii_case(".git") && crate::secret_names::is_secret_name(&part)
    });

    if listed {
        return true;
    }

    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    let parts: Vec<String> = path
        .components()
        .map(|part| part.as_os_str().to_string_lossy().to_lowercase())
        .collect();
    let inside = |folder: &str| parts.iter().rev().skip(1).any(|part| part == folder);

    name.starts_with(".env")
        || name.starts_with("id_")
        || [".pem", ".key", ".p12", ".pfx", ".keystore", ".jks", ".ppk"]
            .iter()
            .any(|ending| name.ends_with(ending))
        || [
            ".npmrc",
            ".netrc",
            "_netrc",
            ".pypirc",
            ".git-credentials",
            ".htpasswd",
            "credentials",
            "credentials.json",
            "secrets.json",
            "secrets.yaml",
            "secrets.yml",
            "terraform.tfvars",
        ]
        .contains(&name.as_str())
        || name.starts_with("service-account") && name.ends_with(".json")
        || (name == "config" && (inside(".kube") || inside(".docker") || inside(".ssh")))
        || name == "config.json" && inside(".docker")
        || inside(".aws")
        || inside(".azure")
        || inside("gcloud")
        || inside(".ssh")
        || inside(".gnupg")
}

/// Whether a path BELOW an approved folder is one the search tools never open or list: any segment on the files view's
/// list of credential names (`.git` too, which `read_file` reads but a search has no business in), or a path
/// [`looks_secret`] asks about. Judged below the folder, so a project that lives under a folder with such a name
/// (`~/gcloud/app`) can still be searched; the question for the folder itself is the caller's.
pub fn closed_to_search(below: &std::path::Path) -> bool {
    below
        .components()
        .any(|part| crate::secret_names::is_secret_name(&part.as_os_str().to_string_lossy()))
        || looks_secret(below)
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;
    use std::path::Path;

    use super::*;

    #[test]
    fn the_first_line_is_the_keys_and_the_rest_stays_for_the_reader() {
        let mut input = Cursor::new(
            "{\"ANTHROPIC_API_KEY\":\"sk-one-two\"}\n{\"jsonrpc\":\"2.0\"}\n"
                .as_bytes()
                .to_vec(),
        );
        let vars = read_preamble(&mut input).unwrap();

        assert_eq!(vars.get("ANTHROPIC_API_KEY").as_deref(), Some("sk-one-two"));

        let mut rest = String::new();

        input.read_line(&mut rest).unwrap();
        assert_eq!(rest, "{\"jsonrpc\":\"2.0\"}\n");
    }

    #[test]
    fn keys_from_the_line_are_not_read_from_the_environment_but_other_settings_are() {
        std::env::set_var("OPENAI_API_KEY", "sk-env-should-not-count");
        std::env::set_var("NEORE_AGENT_MODEL", "env-model");

        let vars = read_preamble(&mut Cursor::new(
            "{\"ANTHROPIC_API_KEY\":\"sk-line-key\"}\n"
                .as_bytes()
                .to_vec(),
        ))
        .unwrap();

        assert_eq!(
            vars.get("ANTHROPIC_API_KEY").as_deref(),
            Some("sk-line-key")
        );
        assert_eq!(
            vars.get("OPENAI_API_KEY"),
            None,
            "a key the line does not carry is not taken from the environment"
        );
        assert_eq!(vars.get("NEORE_AGENT_MODEL").as_deref(), Some("env-model"));
        assert!(!vars
            .secret_values()
            .contains(&"sk-env-should-not-count".to_owned()));

        // Without the line (a person's own launch) the environment is the fallback.
        assert_eq!(
            Vars::default().get("OPENAI_API_KEY").as_deref(),
            Some("sk-env-should-not-count")
        );

        std::env::remove_var("OPENAI_API_KEY");
        std::env::remove_var("NEORE_AGENT_MODEL");
    }

    #[test]
    fn only_keys_and_tokens_on_the_line_are_secrets_and_settings_are_left_in_the_text() {
        let vars = read_preamble(&mut Cursor::new(
            "{\"ANTHROPIC_API_KEY\":\"sk-line-key\",\"NEORE_GATEWAY_TOKEN\":\"gw-token-value\",\"NEORE_AGENT_CONTEXT\":\"200000\",\"ANTHROPIC_BASE_URL\":\"http://127.0.0.1:9\"}\n"
                .as_bytes()
                .to_vec(),
        ))
        .unwrap();
        let held = vars.secret_values();

        assert!(
            held.contains(&"sk-line-key".to_owned()) && held.contains(&"gw-token-value".to_owned())
        );
        assert!(
            !held.contains(&"200000".to_owned())
                && !held.contains(&"http://127.0.0.1:9".to_owned())
        );

        let scrubbed =
            Scrubber::new(held).scrub("context 200000 at http://127.0.0.1:9 with sk-line-key");

        assert_eq!(
            scrubbed,
            "context 200000 at http://127.0.0.1:9 with [secret removed]"
        );
        assert!(is_secret_name("openai_api_key") && !is_secret_name("NEORE_AGENT_MODEL"));
    }

    #[test]
    fn a_first_line_that_is_not_keys_is_refused_without_quoting_it() {
        for line in [
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\"}\n",
            "[\"sk-secret-value\"]\n",
            "sk-secret-value\n",
            "{\"A\":\"sk-secret-value\"",
            "",
        ] {
            let error = read_preamble(&mut Cursor::new(line.as_bytes().to_vec()))
                .err()
                .expect(line);

            assert!(!error.contains("sk-secret"), "{error}");
        }
    }

    #[test]
    fn a_secret_is_removed_from_text_and_json_and_short_words_are_left() {
        let scrubber = Scrubber::new(["sk-ant-123456".to_owned(), "tok".to_owned()]);

        assert_eq!(
            scrubber.scrub("key sk-ant-123456 and tok"),
            "key [secret removed] and tok"
        );
        assert_eq!(
            scrubber.scrub_json(&serde_json::json!({ "a": ["x sk-ant-123456"] })),
            serde_json::json!({ "a": ["x [secret removed]"] })
        );
    }

    #[test]
    fn a_read_that_starts_or_stops_inside_a_key_shows_none_of_it() {
        let scrub = Scrubber::new(["SECRETVALUE-abcdefghij".to_owned()]);
        let key = b"SECRETVALUE-abcdefghij";

        // Starting inside the key, with what is ahead known or not.
        assert_eq!(scrub.finish_len(&key[..6], &key[6..]), 16);
        assert_eq!(scrub.finish_len(&key[..6], b"VALUE-ab"), 8);
        assert_eq!(scrub.finish_len(b"xxxxxx", &key[6..]), 0);
        assert_eq!(scrub.leading_end(&key[6..]), 16);
        assert_eq!(
            scrub.leading_end(&key[19..]),
            0,
            "three bytes are not taken for a key"
        );
        assert_eq!(scrub.leading_end(b"plain text"), 0);

        // Stopping inside it: the start of the key at the end of what is written so far.
        assert_eq!(scrub.trailing_start(b"x SECRETVALUE-abc"), 15);
        assert_eq!(scrub.trailing_start(b"ends with S"), 1);
        assert_eq!(scrub.trailing_start(b"no start here"), 0);
        // A whole key is not a start of one: it is scrubbed where it stands.
        assert_eq!(scrub.trailing_start(b"x SECRETVALUE-abcdefghij"), 0);
        assert_eq!(Scrubber::default().trailing_start(b"anything"), 0);
    }

    #[test]
    fn files_that_hold_secrets_are_recognised() {
        for yes in [
            "/w/.env",
            "/w/.ENV.local",
            "/w/server.pem",
            "/w/id_rsa",
            "/w/.pgpass",
            "/w/vault.kdbx",
            "/w/.npmrc",
            "/w/.netrc",
            "/w/.aws/credentials",
            "/w/.config/gcloud/application_default_credentials.json",
            "/w/.kube/config",
            "/w/.docker/config.json",
            "/w/service-account-prod.json",
        ] {
            assert!(looks_secret(Path::new(yes)), "{yes}");
        }

        for no in [
            "/w/.git/config",
            "/w/.github/ci.yml",
            "/w/src/main.rs",
            "/w/README.md",
            "/w/environment.ts",
            "/w/config.toml",
            "/w/keys.md",
        ] {
            assert!(!looks_secret(Path::new(no)), "{no}");
        }
    }
}
