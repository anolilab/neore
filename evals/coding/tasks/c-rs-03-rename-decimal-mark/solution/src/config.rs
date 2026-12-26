//! Settings: a `key = value` file and `LEDGERX_*` environment variables over the defaults.
use crate::errors::{Error, Result};

/// The settings keys, in the order the documentation lists them.
pub const KEYS: [&str; 5] = ["journal", "default_currency", "decimal_separator", "depth", "color"];

/// The environment variable that overrides a key: `LEDGERX_` and the key in capitals.
pub fn env_name(key: &str) -> String {
    format!("LEDGERX_{}", key.to_ascii_uppercase())
}

/// Every setting of a run.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Settings {
    pub journal: String,
    pub default_currency: String,
    pub decimal_mark: char,
    pub depth: usize,
    pub color: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Settings { journal: "journal.ledger".into(), default_currency: "USD".into(), decimal_mark: '.', depth: 0, color: false }
    }
}

impl Settings {
    /// Applies the lines of a settings file; blank lines and `#` lines are skipped, an unknown key is an error.
    pub fn apply_file(&mut self, text: &str) -> Result<()> {
        for (index, line) in text.lines().enumerate() {
            let line = line.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            let (key, value) = line.split_once('=').ok_or_else(|| Error::Config(format!("line {}: expected key = value", index + 1)))?;
            self.set(key.trim(), value.trim()).map_err(|error| match error {
                Error::Config(message) => Error::Config(format!("line {}: {message}", index + 1)),
                other => other,
            })?;
        }
        Ok(())
    }

    /// Applies the environment: `lookup` answers a variable name (`std::env::var(..).ok()` in the program, a map in tests).
    pub fn apply_env(&mut self, lookup: impl Fn(&str) -> Option<String>) -> Result<()> {
        for key in KEYS {
            if let Some(value) = lookup(&env_name(key)) {
                self.set(key, &value)?;
            }
        }
        Ok(())
    }

    /// Sets one key by name.
    pub fn set(&mut self, key: &str, value: &str) -> Result<()> {
        match key {
            "journal" => self.journal = value.to_string(),
            "default_currency" => {
                if value.len() != 3 || !value.chars().all(|c| c.is_ascii_alphabetic()) {
                    return Err(Error::Config(format!("default_currency must be a three-letter code, not {value:?}")));
                }
                self.default_currency = value.to_ascii_uppercase();
            }
            "decimal_separator" => {
                self.decimal_mark = match value {
                    "." | "dot" => '.',
                    "," | "comma" => ',',
                    _ => return Err(Error::Config(format!("decimal_separator must be . or , (or dot or comma), not {value:?}"))),
                }
            }
            "depth" => self.depth = value.parse().map_err(|_| Error::Config(format!("depth must be a number, not {value:?}")))?,
            "color" => {
                self.color = match value {
                    "true" | "yes" | "on" => true,
                    "false" | "no" | "off" => false,
                    _ => return Err(Error::Config(format!("color must be true or false, not {value:?}"))),
                }
            }
            "decimal_mark" => return Err(Error::Config(format!("unknown key {key:?} (renamed to \"decimal_separator\")"))),
            _ => return Err(Error::Config(format!("unknown key {key:?}"))),
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_then_environment() {
        let mut s = Settings::default();
        s.apply_file("# mine\njournal = books.ledger\ndecimal_separator = comma\ndepth = 2\n").unwrap();
        assert_eq!((s.journal.as_str(), s.decimal_mark, s.depth), ("books.ledger", ',', 2));
        s.apply_env(|name| (name == "LEDGERX_DEPTH").then(|| "3".to_string())).unwrap();
        assert_eq!(s.depth, 3);
    }

    #[test]
    fn errors_name_their_line() {
        let error = Settings::default().apply_file("depth = 1\ncolour = red\n").unwrap_err();
        assert_eq!(error.to_string(), "settings: line 2: unknown key \"colour\"");
        assert!(Settings::default().apply_file("decimal_separator = ;").is_err());
        assert!(Settings::default().apply_file("default_currency = EURO").is_err());
    }

    #[test]
    fn env_names() {
        assert_eq!(env_name("decimal_separator"), "LEDGERX_DECIMAL_SEPARATOR");
        assert!(KEYS.iter().all(|key| !env_name(key).contains(char::is_lowercase)));
    }
}
