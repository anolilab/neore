//! A whole year through the library: periodic entries, queries, reports and an export. The steps are printed; the output is long on purpose.
mod common;

use ledgerx::dates::Date;
use ledgerx::export::{self, Format};
use ledgerx::filters::Query;
use ledgerx::journal::Journal;
use ledgerx::report::{self, Options};

const YEAR: &str = "\
account assets:bank
account expenses:rent
account expenses:tax
account expenses:utilities
account income:salary
commodity USD

~ monthly from 2026-01-31 to 2026-12-31 | Salary
    assets:bank        $4,000.00
    income:salary

~ monthly from 2026-01-15 to 2026-12-15 | Utilities
    expenses:utilities   $96.40
    assets:bank

~ quarterly from 2026-01-31 to 2026-10-31 | Estimated tax
    expenses:tax         $900.00
    assets:bank

~ weekly from 2026-01-01 to 2026-12-31 | Rent share
    expenses:rent        $65.00
    assets:bank
";

#[test]
fn a_year_of_periodic_entries() {
    let journal = Journal::parse(YEAR).unwrap();
    println!("parsed {} transactions", journal.transactions.len());
    let today = Date::new(2026, 12, 31).unwrap();
    let options = Options::default();
    let everything = Query::parse("", today).unwrap();

    println!("--- every transaction");
    for transaction in &journal.transactions {
        println!("{} {:<16} {} postings", transaction.date, transaction.payee, transaction.postings.len());
    }

    println!("--- register of the bank account");
    let query = Query::parse("acct:assets", today).unwrap();
    for line in report::register(&journal, &query, &options) {
        println!("{line}");
    }

    println!("--- balance");
    for line in report::balance(&journal, &everything, &options) {
        println!("{line}");
    }

    println!("--- monthly totals");
    for line in report::monthly(&journal, &everything, &options) {
        println!("{line}");
    }

    println!("--- export of the last three months");
    let recent = Query::parse("since:-3m", today).unwrap();
    for line in export::rows(&journal, &recent, Format::Csv, &options) {
        println!("{line}");
    }

    let salary: Vec<String> = journal.transactions.iter().filter(|t| t.payee == "Salary").map(|t| t.date.to_string()).collect();
    println!("salary dates: {salary:?}");
    assert_eq!(
        salary,
        ["2026-01-31", "2026-02-28", "2026-03-31", "2026-04-30", "2026-05-31", "2026-06-30", "2026-07-31", "2026-08-31", "2026-09-30", "2026-10-31", "2026-11-30", "2026-12-31"]
    );

    let tax: Vec<String> = journal.transactions.iter().filter(|t| t.payee == "Estimated tax").map(|t| t.date.to_string()).collect();
    assert_eq!(tax, ["2026-01-31", "2026-04-30", "2026-07-31", "2026-10-31"]);

    let december = Query::parse("date:2026-10-01..2026-12-31 since:-3m", today).unwrap();
    let rows = export::rows(&journal, &december, Format::Csv, &options);
    assert!(rows.iter().any(|row| row.starts_with("2026-09-30")), "the window starts on the same day three months back: {rows:?}");
}
