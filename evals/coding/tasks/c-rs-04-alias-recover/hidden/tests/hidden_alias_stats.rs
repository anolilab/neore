mod common;

use common::{journal, ledgerx, stderr, stdout, HOUSEHOLD};
use ledgerx::account::Account;
use ledgerx::journal::Journal;

#[test]
fn hidden_an_alias_books_postings_to_its_account() {
    let journal = Journal::parse("alias food = expenses:food\nalias bank = assets:bank\n\n2026-01-01 Shop\n    food   $5\n    bank\n").unwrap();
    let accounts: Vec<&str> = journal.transactions[0].postings.iter().map(|p| p.account.as_str()).collect();
    assert_eq!(accounts, ["expenses:food", "assets:bank"]);
    assert_eq!(journal.aliases.get("food"), Some(&Account::new("expenses:food")));
    assert_eq!(journal.aliases.len(), 2);
}

#[test]
fn hidden_only_a_whole_account_text_is_an_alias_and_aliases_do_not_nest() {
    let journal = Journal::parse("alias food = expenses:food\nalias eat = food\n\n2026-01-01 Shop\n    food:snacks   $5\n    eat   $-5\n").unwrap();
    let accounts: Vec<&str> = journal.transactions[0].postings.iter().map(|p| p.account.as_str()).collect();
    assert_eq!(accounts, ["food:snacks", "food"], "`food:snacks` is not the alias, and `eat` stands for the text `food`, which is not resolved again");
}

#[test]
fn hidden_an_alias_applies_only_below_its_line() {
    let journal = Journal::parse("2026-01-01 Early\n    food   $1\n    cash\n\nalias food = expenses:food\n\n2026-01-02 Late\n    food   $2\n    cash\n").unwrap();
    assert_eq!(journal.transactions[0].postings[0].account.as_str(), "food");
    assert_eq!(journal.transactions[1].postings[0].account.as_str(), "expenses:food");
}

#[test]
fn hidden_alias_mistakes_are_parse_errors_with_their_line() {
    let twice = Journal::parse("alias a = x:y\nalias a = x:z\n").unwrap_err().to_string();
    assert_eq!(twice, "line 2: the alias a is already defined");
    for bad in ["alias nothing\n", "alias = x:y\n", "alias a =\n", "alias a b = x:y\n", "alias a:b = x:y\n"] {
        let error = Journal::parse(bad).unwrap_err().to_string();
        assert!(error.starts_with("line 1:") && error.contains("alias NAME = ACCOUNT"), "{bad:?} gave {error}");
    }
}

#[test]
fn hidden_strict_check_sees_the_resolved_account() {
    let path = journal("alias-strict", "account expenses:food\naccount assets:bank\nalias food = expenses:food\n\n2026-01-01 Shop\n    food   $5\n    assets:bank\n");
    let output = ledgerx(&["check", "--file", path.to_str().unwrap(), "--strict"]);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[test]
fn hidden_stats_of_a_whole_journal() {
    let path = journal("stats", HOUSEHOLD);
    let output = ledgerx(&["stats", "--file", path.to_str().unwrap()]);
    assert!(output.status.success(), "{}", stderr(&output));
    assert_eq!(stdout(&output), "transactions: 6\npostings: 12\naccounts: 5\ncurrencies: USD\nfirst: 2026-01-02\nlast: 2026-02-03\n");
}

#[test]
fn hidden_stats_follow_the_query() {
    let path = journal("stats-query", HOUSEHOLD);
    let output = ledgerx(&["stats", "--file", path.to_str().unwrap(), "--query", "acct:expenses:food date:2026-01-05.."]);
    assert_eq!(stdout(&output), "transactions: 1\npostings: 1\naccounts: 1\ncurrencies: USD\nfirst: 2026-01-11\nlast: 2026-01-11\n");
    let none = ledgerx(&["stats", "--file", path.to_str().unwrap(), "--query", "payee:nobody"]);
    assert_eq!(stdout(&none), "transactions: 0\npostings: 0\naccounts: 0\ncurrencies: -\nfirst: -\nlast: -\n");
}

#[test]
fn hidden_stats_list_every_currency_in_order() {
    let path = journal("stats-currencies", "2026-03-01 A\n    x   5 EUR\n    y   -5 EUR\n\n2026-03-02 B\n    x   $1\n    y   $-1\n\n2026-03-03 C\n    x   2 GBP\n    y   -2 GBP\n");
    let output = ledgerx(&["stats", "--file", path.to_str().unwrap()]);
    assert!(stdout(&output).contains("currencies: EUR, GBP, USD\n"), "{}", stdout(&output));
}

#[test]
fn hidden_help_lists_the_new_command() {
    assert!(stdout(&ledgerx(&["help"])).contains("<balance|register|monthly|export|check|stats|help>"));
}
