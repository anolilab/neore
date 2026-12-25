//! The command line: `ledgerx <command> [options]`.
//!
//! ```text
//! commands:  balance  register  monthly  export  check  help
//! options:   --file PATH         the journal (default: the `journal` setting)
//!            --config PATH       a settings file (default: ledgerx.conf next to the journal, when it exists)
//!            --query TEXT        narrow the report (see the filters module)
//!            --format csv|json   the format of `export`
//!            --strict            with `check`: also refuse undeclared accounts
//!            --depth N, --decimal-separator MARK, --default-currency CODE, --color BOOL   the settings of the same names
//! ```
use std::fs;
use std::path::Path;

use crate::check;
use crate::config::{self, Settings};
use crate::dates::Date;
use crate::errors::{Error, Result};
use crate::export::{self, Format};
use crate::filters::Query;
use crate::journal::Journal;
use crate::report::{self, Options};

/// Everything a run needs from outside: its arguments, the environment, and today's date.
pub struct Context<'a> {
    pub args: &'a [String],
    pub env: &'a dyn Fn(&str) -> Option<String>,
    pub today: Date,
}

#[derive(Debug, Default)]
struct Parsed {
    command: String,
    file: Option<String>,
    config: Option<String>,
    query: String,
    format: Option<String>,
    strict: bool,
    overrides: Vec<(String, String)>,
}

/// The text of `ledgerx help`: the commands, and every option that is also a setting (built from the settings keys, so a new key shows up here).
pub fn usage() -> String {
    let mut text = String::from("usage: ledgerx <balance|register|monthly|export|check|help> [options]\n\noptions:\n");
    text.push_str("  --file PATH          the journal file\n  --config PATH        a settings file\n  --query TEXT         narrow the report\n  --format csv|json    the format of export\n  --strict             with check: refuse undeclared accounts\n");
    for key in config::KEYS {
        if key != "journal" {
            text.push_str(&format!("  {:<20} setting {key}; environment {}\n", format!("--{} VALUE", key.replace('_', "-")), config::env_name(key)));
        }
    }
    text.push_str("\nexample: ledgerx balance --depth 2 --decimal-separator , --query acct:expenses\n");
    text
}

fn parse_args(args: &[String]) -> Result<Parsed> {
    let mut parsed = Parsed::default();
    let mut iter = args.iter();
    parsed.command = iter.next().cloned().unwrap_or_else(|| "help".to_string());
    while let Some(arg) = iter.next() {
        let Some(name) = arg.strip_prefix("--") else {
            return Err(Error::Usage(format!("unexpected argument {arg}")));
        };
        if name == "strict" {
            parsed.strict = true;
            continue;
        }
        let value = iter.next().ok_or_else(|| Error::Usage(format!("--{name} needs a value")))?.clone();
        match name {
            "file" => parsed.file = Some(value),
            "config" => parsed.config = Some(value),
            "query" => parsed.query = value,
            "format" => parsed.format = Some(value),
            _ => {
                let key = name.replace('-', "_");
                if key == "decimal_mark" {
                    return Err(Error::Usage(format!("unknown option --{name} (renamed to --decimal-separator)")));
                }
                if !config::KEYS.contains(&key.as_str()) {
                    return Err(Error::Usage(format!("unknown option --{name}")));
                }
                parsed.overrides.push((key, value));
            }
        }
    }
    Ok(parsed)
}

/// Runs a command and returns what it prints.
pub fn run(context: &Context) -> Result<String> {
    let parsed = parse_args(context.args)?;
    if parsed.command == "help" {
        return Ok(usage());
    }
    let mut settings = Settings::default();
    let config_path = parsed.config.clone().or_else(|| {
        let beside = Path::new(parsed.file.as_deref().unwrap_or(&settings.journal)).with_file_name("ledgerx.conf");
        beside.exists().then(|| beside.to_string_lossy().into_owned())
    });
    if let Some(path) = config_path {
        settings.apply_file(&fs::read_to_string(&path)?)?;
    }
    settings.apply_env(context.env)?;
    for (key, value) in &parsed.overrides {
        settings.set(key, value)?;
    }
    let path = parsed.file.clone().unwrap_or_else(|| settings.journal.clone());
    let journal = Journal::parse(&fs::read_to_string(&path)?)?;
    let query = Query::parse(&parsed.query, context.today)?;
    let options = Options { depth: settings.depth, decimal_mark: settings.decimal_mark };
    let lines = match parsed.command.as_str() {
        "balance" => report::balance(&journal, &query, &options),
        "register" => report::register(&journal, &query, &options),
        "monthly" => report::monthly(&journal, &query, &options),
        "export" => {
            let name = parsed.format.as_deref().unwrap_or("csv");
            let format = Format::parse(name).ok_or_else(|| Error::Usage(format!("unknown format {name}")))?;
            export::rows(&journal, &query, format, &options)
        }
        "check" => {
            let problems = check::problems(&journal, parsed.strict);
            if parsed.strict && !problems.is_empty() {
                return Err(Error::Strict(problems.join("; ")));
            }
            if problems.is_empty() {
                vec![format!("ok: {} transactions", journal.transactions.len())]
            } else {
                problems
            }
        }
        other => return Err(Error::Usage(format!("unknown command {other}"))),
    };
    Ok(lines.iter().map(|line| format!("{line}\n")).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn parses_options_and_settings_flags() {
        let parsed = parse_args(&args(&["balance", "--file", "a.ledger", "--decimal-separator", ",", "--strict", "--depth", "2"])).unwrap();
        assert_eq!(parsed.file.as_deref(), Some("a.ledger"));
        assert!(parsed.strict);
        assert_eq!(parsed.overrides, [("decimal_separator".to_string(), ",".to_string()), ("depth".to_string(), "2".to_string())]);
    }

    #[test]
    fn rejects_unknown_things() {
        assert!(parse_args(&args(&["balance", "--colour", "red"])).is_err());
        assert!(parse_args(&args(&["balance", "stray"])).is_err());
        assert!(parse_args(&args(&["balance", "--file"])).is_err());
    }

    #[test]
    fn usage_lists_the_settings() {
        let text = usage();
        assert!(text.contains("--decimal-separator VALUE") && text.contains("LEDGERX_DECIMAL_SEPARATOR") && !text.contains("--journal VALUE"));
    }
}
