mod common;

use ledgerx::{amount, check, usd};
use ledgerx::dates::Date;
use ledgerx::export::{self, Format};
use ledgerx::filters::Query;
use ledgerx::journal::Journal;
use ledgerx::report::{self, Options};

const TWO_CURRENCIES: &str = "\
commodity USD
commodity EUR

2026-03-01 * Hotel | berlin
    expenses:travel     120.50 EUR
    assets:bank

2026-03-02 Cafe
    expenses:food       $4.25
    assets:cash

2026-03-03 * Exchange
    assets:euro         500.00 EUR
    assets:bank         $-540.00
    equity:fx           $540.00
    equity:fx           -500.00 EUR
";

fn everything() -> Query {
    Query::parse("", Date::new(2026, 4, 1).unwrap()).unwrap()
}

#[test]
fn hidden_the_shorthand_macros_build_the_same_amounts() {
    assert_eq!(usd!(3, 50).minor(), 350);
    assert_eq!(usd!(-2).minor(), -200);
    assert_eq!(usd!(3).currency().code(), "USD");
    let euro = amount!(-700, "eur");
    assert_eq!((euro.minor(), euro.currency().code()), (-700, "EUR"));
    assert_eq!(usd!(1, 5), amount!(105, "USD"));
}

#[test]
fn hidden_parsing_keeps_every_amount_syntax() {
    let journal = Journal::parse(TWO_CURRENCIES).unwrap();
    let hotel = &journal.transactions[0];
    assert_eq!(hotel.postings[0].amount, Some(amount!(12_050, "EUR")));
    assert_eq!(hotel.postings[1].amount, Some(amount!(-12_050, "EUR")), "the open posting takes the balance in the right currency");
    assert_eq!(journal.transactions[1].postings[0].amount, Some(usd!(4, 25)));
    assert!(Journal::parse("2026-01-01 Shop\n    a   12.345\n    b\n").unwrap_err().to_string().contains("not a number"));
    assert!(Journal::parse("2026-01-01 Shop\n    a   5 EURO\n    b\n").unwrap_err().to_string().contains("not a currency"));
}

#[test]
fn hidden_balance_and_register_output_is_unchanged() {
    let journal = Journal::parse(TWO_CURRENCIES).unwrap();
    let lines = report::balance(&journal, &everything(), &Options::default());
    assert!(lines.iter().any(|l| l.starts_with("expenses:travel") && l.ends_with("120.50 EUR")), "{lines:?}");
    assert!(lines.iter().any(|l| l.starts_with("assets:bank") && l.contains("-540.00 USD") && l.contains("-120.50 EUR")), "{lines:?}");
    let register = report::register(&journal, &Query::parse("acct:expenses", Date::new(2026, 4, 1).unwrap()).unwrap(), &Options::default());
    assert_eq!(register.len(), 2);
    assert!(register[0].ends_with("120.50 EUR           120.50 EUR") || register[0].trim_end().ends_with("120.50 EUR"), "{}", register[0]);
    let european = report::balance(&journal, &everything(), &Options { depth: 0, decimal_mark: ',' });
    assert!(european.iter().any(|l| l.contains("120,50 EUR")), "{european:?}");
}

#[test]
fn hidden_exports_are_unchanged() {
    let journal = Journal::parse(TWO_CURRENCIES).unwrap();
    let csv = export::rows(&journal, &Query::parse("payee:hotel acct:expenses", Date::new(2026, 4, 1).unwrap()).unwrap(), Format::Csv, &Options::default());
    assert_eq!(csv, ["date,cleared,payee,account,amount,currency", "2026-03-01,yes,Hotel,expenses:travel,120.50,EUR"]);
    let json = export::rows(&journal, &Query::parse("payee:cafe acct:expenses", Date::new(2026, 4, 1).unwrap()).unwrap(), Format::Json, &Options::default());
    assert_eq!(json, ["{\"date\":\"2026-03-02\",\"cleared\":false,\"payee\":\"Cafe\",\"account\":\"expenses:food\",\"cents\":425,\"currency\":\"USD\"}"]);
}

#[test]
fn hidden_monthly_counts_dollars_only() {
    let journal = Journal::parse("2026-03-01 Pay\n    assets:bank   $100\n    income:work\n\n2026-03-02 Pay\n    assets:bank   10 EUR\n    income:work\n\n2026-03-05 Shop\n    expenses:food   $30\n    assets:bank\n").unwrap();
    let lines = report::monthly(&journal, &everything(), &Options::default());
    assert_eq!(lines.len(), 1);
    assert!(lines[0].contains("100.00 USD") && lines[0].contains("30.00 USD") && lines[0].contains("70.00 USD"), "{lines:?}");
}

#[test]
fn hidden_errors_keep_their_wording() {
    let error = Journal::parse("2026-01-05 Shop\n    a   $5\n    b   $-4\n").unwrap_err().to_string();
    assert_eq!(error, "transaction 2026-01-05 Shop: does not balance, off by 1.00 USD (line 1)");
    let mixed = Journal::parse("2026-01-05 Shop\n    a   $5\n    b   -5 EUR\n").unwrap_err().to_string();
    assert!(mixed.contains("the posting without an amount") || mixed.contains("does not balance"), "{mixed}");
    let open = Journal::parse("2026-01-05 Shop\n    a   $5\n    b   5 EUR\n    c\n").unwrap_err().to_string();
    assert!(open.contains("cannot balance two currencies"), "{open}");
}

#[test]
fn hidden_check_reports_an_undeclared_currency_once() {
    let journal = Journal::parse("commodity USD\n\n2026-01-01 Shop\n    a   5 EUR\n    b   -5 EUR\n\n2026-01-02 Shop\n    a   5 EUR\n    b   -5 EUR\n").unwrap();
    let problems = check::problems(&journal, false);
    assert_eq!(problems.len(), 2);
    assert!(problems.iter().all(|p| p.contains("the currency EUR is not declared")), "{problems:?}");
}

#[test]
fn hidden_the_program_still_prints_european_amounts() {
    let path = common::journal("hidden-money", TWO_CURRENCIES);
    let output = common::ledgerx(&["balance", "--file", path.to_str().unwrap(), "--decimal-mark", ",", "--query", "acct:expenses:travel"]);
    assert!(output.status.success(), "{}", common::stderr(&output));
    assert!(common::stdout(&output).contains("120,50 EUR"), "{}", common::stdout(&output));
}
