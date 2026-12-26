mod common;

use std::fs;

use common::{journal, ledgerx, ledgerx_env, stderr, stdout, HOUSEHOLD};
use ledgerx::config::{env_name, Settings, KEYS};

#[test]
fn hidden_the_new_flag_works_and_the_old_one_says_where_it_went() {
    let path = journal("flag", HOUSEHOLD);
    let file = path.to_str().unwrap();
    let ok = ledgerx(&["balance", "--file", file, "--decimal-separator", ",", "--query", "acct:income"]);
    assert!(stdout(&ok).contains("-6.400,00 USD"), "{}", stdout(&ok));
    let old = ledgerx(&["balance", "--file", file, "--decimal-mark", ","]);
    assert!(!old.status.success());
    assert_eq!(stderr(&old).trim(), "ledgerx: usage: unknown option --decimal-mark (renamed to --decimal-separator)");
}

#[test]
fn hidden_the_settings_file_takes_the_new_key_only() {
    let mut settings = Settings::default();
    settings.apply_file("decimal_separator = comma\n").unwrap();
    assert_eq!(settings.decimal_mark, ',');
    let error = Settings::default().apply_file("depth = 2\ndecimal_mark = comma\n").unwrap_err().to_string();
    assert_eq!(error, "settings: line 2: unknown key \"decimal_mark\" (renamed to \"decimal_separator\")");
    assert!(KEYS.contains(&"decimal_separator") && !KEYS.contains(&"decimal_mark"));
}

#[test]
fn hidden_the_environment_takes_the_new_name_only() {
    assert_eq!(env_name("decimal_separator"), "LEDGERX_DECIMAL_SEPARATOR");
    let path = journal("env", HOUSEHOLD);
    let file = path.to_str().unwrap();
    let new = ledgerx_env(&["balance", "--file", file, "--query", "acct:income"], &[("LEDGERX_DECIMAL_SEPARATOR", "comma")]);
    assert!(stdout(&new).contains("-6.400,00 USD"), "{}", stdout(&new));
    let old = ledgerx_env(&["balance", "--file", file, "--query", "acct:income"], &[("LEDGERX_DECIMAL_MARK", "comma")]);
    assert!(old.status.success() && stdout(&old).contains("-6,400.00 USD"), "the old variable must be ignored: {}", stdout(&old));
}

#[test]
fn hidden_the_help_text_names_the_new_setting() {
    let help = stdout(&ledgerx(&["help"]));
    assert!(help.contains("--decimal-separator VALUE") && help.contains("LEDGERX_DECIMAL_SEPARATOR") && help.contains("setting decimal_separator"), "{help}");
    assert!(help.contains("ledgerx balance --depth 2 --decimal-separator ,"), "{help}");
    assert!(!help.contains("decimal-mark") && !help.contains("decimal_mark") && !help.contains("DECIMAL_MARK"), "{help}");
}

#[test]
fn hidden_the_documentation_and_the_sample_follow() {
    let usage = fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/docs/usage.md")).unwrap();
    for stale in ["decimal_mark", "DECIMAL_MARK", "decimal-mark"] {
        assert!(!usage.contains(stale), "docs/usage.md still says {stale}");
    }
    for fresh in ["`decimal_separator`", "`LEDGERX_DECIMAL_SEPARATOR`", "`--decimal-separator`", "decimal_separator = comma"] {
        assert!(usage.contains(fresh), "docs/usage.md lacks {fresh}");
    }
    let sample = fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/ledgerx.sample.conf")).unwrap();
    assert!(sample.contains("decimal_separator = .") && !sample.contains("decimal_mark"), "{sample}");
    Settings::default().apply_file(&sample).expect("the sample file parses");
}
