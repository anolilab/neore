//! The environment a coding agent starts with, shared by the desktop (which plans a start) and `neore-host` (which
//! builds the agent's environment on the server from its own). It is a list, not a copy: only what [`BUILT_ENV_NAMES`]
//! names passes from the process's own environment, and a user variable that Neore keeps for itself is refused.

use std::collections::BTreeMap;
use std::ffi::OsString;

pub const MAX_ENV_NAME: usize = 128;
pub const MAX_ENV_VALUE_BYTES: usize = 8 * 1024;

/// Variables copied from the app's own environment into an agent's. Everything else is dropped, so no Neore
/// or Electron variable, token or `NODE_OPTIONS` reaches the agent. Matched case-insensitively (Windows).
const BUILT_ENV_NAMES: &[&str] = &[
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "LANG",
    "LANGUAGE",
    "TZ",
    "TERM",
    "TMPDIR",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_STATE_HOME",
    "XDG_CACHE_HOME",
    "XDG_RUNTIME_DIR",
    // Windows
    "SYSTEMROOT",
    "SYSTEMDRIVE",
    "WINDIR",
    "COMSPEC",
    "PATHEXT",
    "USERPROFILE",
    "USERNAME",
    "HOMEDRIVE",
    "HOMEPATH",
    "APPDATA",
    "LOCALAPPDATA",
    "PROGRAMDATA",
    "PROGRAMFILES",
    "TEMP",
    "TMP",
];
/// Locale variables are many (`LC_ALL`, `LC_CTYPE`, …); all of them pass.
const BUILT_ENV_PREFIXES: &[&str] = &["LC_"];

/// Names Neore keeps for itself. A user variable with one of these is refused, so the agent can never be handed
/// a Neore or Electron setting, or a Node option that loads code, through this list.
const RESERVED_PREFIXES: &[&str] = &["NEORE_", "ELECTRON_"];
const RESERVED_NAMES: &[&str] = &["NODE_OPTIONS"];

/// The one `NEORE_` name a person may set, spelled exactly so: it asks for the gateway as the first-party agent's model route
/// ([`crate::agent_policy::MODEL_ROUTE_NAME`]). It is only a request: the route exists when a mint gave the session a token,
/// and the token's own name (`NEORE_GATEWAY_TOKEN`) stays reserved, so no variable of a person's can hold one.
const SETTABLE_NEORE_NAMES: &[&str] = &[crate::agent_policy::MODEL_ROUTE_NAME];

/// Whether `name` is one Neore keeps for itself (case-insensitive: Windows names are).
pub fn is_reserved_env_name(name: &str) -> bool {
    // As written, not upper-cased: the agent and the plan read this one name exactly, so another spelling of it would be a
    // variable that does nothing yet slips past the rule.
    if SETTABLE_NEORE_NAMES.contains(&name) {
        return false;
    }

    let upper = name.to_ascii_uppercase();

    RESERVED_NAMES.contains(&upper.as_str())
        || RESERVED_PREFIXES
            .iter()
            .any(|prefix| upper.starts_with(prefix))
}

/// The error never repeats a value.
pub fn validate_env_var(name: &str, value: &str) -> Result<(), String> {
    let name_ok = (1..=MAX_ENV_NAME).contains(&name.len())
        && name
            .bytes()
            .enumerate()
            .all(|(i, b)| b == b'_' || b.is_ascii_alphabetic() || (i > 0 && b.is_ascii_digit()));

    if !name_ok {
        return Err(
            "a variable name is letters, digits and _, and does not start with a digit".into(),
        );
    }

    if is_reserved_env_name(name) {
        return Err(format!("{name} is reserved by Neore"));
    }

    if value.len() > MAX_ENV_VALUE_BYTES || value.contains('\0') {
        return Err(format!("{name}: the value is too long or contains a NUL"));
    }

    Ok(())
}

/// The variables an agent starts with before the user's: only what [`BUILT_ENV_NAMES`] lists, from `vars`
/// (the app's own environment). Not inherited.
pub fn built_env(vars: impl Iterator<Item = (String, String)>) -> BTreeMap<String, String> {
    vars.filter(|(name, value)| {
        let upper = name.to_ascii_uppercase();

        (BUILT_ENV_NAMES.contains(&upper.as_str())
            || BUILT_ENV_PREFIXES
                .iter()
                .any(|prefix| upper.starts_with(prefix)))
            && !value.contains('\0')
    })
    .collect()
}

/// The variables that say which characters a program reads and writes, strongest first. An empty one says nothing.
const LOCALE_NAMES: &[&str] = &["LC_ALL", "LC_CTYPE", "LANG"];

/// The character set an agent gets on a Mac when nothing says one. `en_US.UTF-8` is on every Mac, and `LC_CTYPE` alone
/// leaves the language of messages and the formats of numbers and dates as they were.
pub const MAC_CTYPE: &str = "en_US.UTF-8";

/// An app started from the Dock has no locale, and a program in the C locale takes every letter beyond ASCII for
/// unknown bytes. On a Mac (`mac`, a parameter so the rule is tested everywhere), `LC_CTYPE` is set when none of
/// [`LOCALE_NAMES`] is; a locale the app or the person set stays as it is. Called on the finished environment, after the
/// person's variables, by the machine the agent runs on: never on the variables a desktop sends to a server.
pub fn default_ctype(env: &mut BTreeMap<String, String>, mac: bool) {
    let unset = LOCALE_NAMES
        .iter()
        .all(|name| env.get(*name).is_none_or(|value| value.is_empty()));

    if mac && unset {
        env.insert("LC_CTYPE".to_owned(), MAC_CTYPE.to_owned());
    }
}

/// The app's own environment as text. A variable whose name or value is not UTF-8 is skipped: `env::vars`
/// panics on one, and a panic here would take the Electron main process down with it.
pub fn app_vars(
    vars: impl Iterator<Item = (OsString, OsString)>,
) -> impl Iterator<Item = (String, String)> {
    vars.filter_map(|(name, value)| Some((name.into_string().ok()?, value.into_string().ok()?)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
        pairs
            .iter()
            .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
            .collect()
    }

    #[test]
    fn a_mac_without_a_locale_gets_a_utf8_character_set_and_nothing_else() {
        let mut none = env(&[("PATH", "/usr/bin")]);

        default_ctype(&mut none, true);
        assert_eq!(none, env(&[("PATH", "/usr/bin"), ("LC_CTYPE", MAC_CTYPE)]));

        // An empty variable says nothing.
        let mut empty = env(&[("LANG", ""), ("LC_ALL", "")]);

        default_ctype(&mut empty, true);
        assert_eq!(empty.get("LC_CTYPE").map(String::as_str), Some(MAC_CTYPE));
        assert_eq!(empty.get("LANG").map(String::as_str), Some(""));
    }

    #[test]
    fn a_locale_that_is_set_stays_and_other_systems_are_left_alone() {
        for (name, value) in [("LC_ALL", "C"), ("LC_CTYPE", "C"), ("LANG", "de_DE.UTF-8")] {
            let mut set = env(&[(name, value)]);

            default_ctype(&mut set, true);
            assert_eq!(set, env(&[(name, value)]), "{name} was overridden");
        }

        // Another LC_ variable says nothing about the character set.
        let mut other = env(&[("LC_TIME", "de_DE.UTF-8")]);

        default_ctype(&mut other, true);
        assert_eq!(other.get("LC_CTYPE").map(String::as_str), Some(MAC_CTYPE));

        let mut linux = env(&[]);

        default_ctype(&mut linux, false);
        assert!(linux.is_empty());
    }
}
