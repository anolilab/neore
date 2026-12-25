mod common;

use common::{journal, ledgerx, ledgerx_env, stderr, stdout, temp_dir, HOUSEHOLD};

#[test]
fn balance_lists_accounts_and_their_parents() {
    let path = journal("balance", HOUSEHOLD);
    let output = ledgerx(&["balance", "--file", path.to_str().unwrap()]);
    assert!(output.status.success(), "{}", stderr(&output));
    let text = stdout(&output);
    assert!(text.contains("assets:bank") && text.contains("4,100.00 USD"), "{text}");
    assert!(text.contains("expenses:rent") && text.contains("2,300.00 USD"), "{text}");
}

#[test]
fn european_decimal_mark_by_flag() {
    let path = journal("mark", HOUSEHOLD);
    let output = ledgerx(&["balance", "--file", path.to_str().unwrap(), "--decimal-separator", ",", "--query", "acct:income"]);
    assert!(stdout(&output).contains("-6.400,00 USD"), "{}", stdout(&output));
}

#[test]
fn european_decimal_mark_from_a_settings_file() {
    let path = journal("conf", HOUSEHOLD);
    std::fs::write(path.with_file_name("ledgerx.conf"), "# household\ndecimal_separator = comma\ndepth = 1\n").unwrap();
    let output = ledgerx(&["balance", "--file", path.to_str().unwrap()]);
    let text = stdout(&output);
    assert!(text.contains("4.100,00 USD") || text.contains("-6.400,00 USD"), "{text}");
    assert_eq!(text.lines().count(), 3, "depth = 1 leaves three top-level accounts: {text}");
}

#[test]
fn decimal_mark_from_the_environment() {
    let path = journal("env", HOUSEHOLD);
    let output = ledgerx_env(&["balance", "--file", path.to_str().unwrap(), "--query", "acct:income"], &[("LEDGERX_DECIMAL_SEPARATOR", "comma")]);
    assert!(stdout(&output).contains("-6.400,00 USD"), "{}", stdout(&output));
}

#[test]
fn export_as_csv_and_json() {
    let path = journal("export", HOUSEHOLD);
    let file = path.to_str().unwrap();
    let csv = stdout(&ledgerx(&["export", "--file", file, "--query", "payee:landlord acct:expenses"]));
    assert_eq!(csv.lines().next(), Some("date,cleared,payee,account,amount,currency"));
    assert!(csv.contains("2026-01-03,yes,Landlord,expenses:rent,1,150.00,USD") || csv.contains("\"1,150.00\",USD"), "{csv}");
    let json = stdout(&ledgerx(&["export", "--file", file, "--format", "json", "--query", "payee:cafe"]));
    assert_eq!(json.lines().count(), 2, "{json}");
    assert!(json.contains("\"payee\":\"Cafe Lune\""));
}

#[test]
fn check_and_strict_check() {
    let path = journal("check", "account assets:bank\n\n2026-01-01 Shop\n    expenses:food   $5\n    assets:bank\n");
    let file = path.to_str().unwrap();
    let plain = ledgerx(&["check", "--file", file]);
    assert!(plain.status.success() && stdout(&plain).starts_with("ok: 1 transactions"), "{}", stdout(&plain));
    let strict = ledgerx(&["check", "--file", file, "--strict"]);
    assert!(!strict.status.success());
    assert!(stderr(&strict).contains("the account expenses:food is not declared"), "{}", stderr(&strict));
}

#[test]
fn unbalanced_journals_fail_with_the_line() {
    let path = journal("bad", "2026-01-01 Shop\n    a   $5\n    b   $-4\n");
    let output = ledgerx(&["balance", "--file", path.to_str().unwrap()]);
    assert!(!output.status.success());
    assert!(stderr(&output).contains("off by 1.00 USD (line 1)"), "{}", stderr(&output));
}

#[test]
fn help_and_mistakes() {
    let help = stdout(&ledgerx(&["help"]));
    assert!(help.contains("--decimal-separator VALUE") && help.contains("LEDGERX_DEPTH"), "{help}");
    let bad = ledgerx(&["balance", "--colour", "red", "--file", "nowhere"]);
    assert!(!bad.status.success() && stderr(&bad).contains("unknown option --colour"), "{}", stderr(&bad));
    let missing = ledgerx(&["balance", "--file", temp_dir("missing").join("none.ledger").to_str().unwrap()]);
    assert!(stderr(&missing).starts_with("ledgerx: io:"), "{}", stderr(&missing));
}
