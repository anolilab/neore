mod common;

use ledgerx::dates::Date;
use ledgerx::export::{self, Format};
use ledgerx::filters::Query;
use ledgerx::journal::Journal;
use ledgerx::report::Options;

fn date(text: &str) -> Date {
    Date::parse(text).unwrap()
}

fn series(text: &str) -> Vec<String> {
    Journal::parse(text).unwrap().transactions.iter().map(|t| t.date.to_string()).collect()
}

#[test]
fn hidden_plus_months_clamps_to_the_last_day() {
    assert_eq!(date("2026-01-31").plus_months(1), date("2026-02-28"));
    assert_eq!(date("2024-01-31").plus_months(1), date("2024-02-29"));
    assert_eq!(date("2026-03-31").plus_months(-1), date("2026-02-28"));
    assert_eq!(date("2026-08-31").plus_months(6), date("2027-02-28"));
    assert_eq!(date("2026-12-31").plus_months(2), date("2027-02-28"));
    assert_eq!(date("2024-02-29").plus_months(12), date("2025-02-28"));
    assert_eq!(date("2024-02-29").plus_months(48), date("2028-02-29"));
    assert_eq!(date("2026-05-31").plus_months(-15), date("2025-02-28"));
}

#[test]
fn hidden_plus_months_leaves_ordinary_days_alone() {
    assert_eq!(date("2026-01-15").plus_months(1), date("2026-02-15"));
    assert_eq!(date("2026-11-30").plus_months(3), date("2027-02-28"));
    assert_eq!(date("2026-06-30").plus_months(0), date("2026-06-30"));
    assert_eq!(date("2026-06-30").plus_months(12), date("2027-06-30"));
}

#[test]
fn hidden_monthly_series_returns_to_its_own_day() {
    let dates = series("~ monthly from 2026-01-31 to 2026-06-30 | Rent\n    expenses:rent   $100\n    assets:bank\n");
    assert_eq!(dates, ["2026-01-31", "2026-02-28", "2026-03-31", "2026-04-30", "2026-05-31", "2026-06-30"]);
    let leap = series("~ monthly from 2024-01-30 to 2024-04-30 | Rent\n    expenses:rent   $100\n    assets:bank\n");
    assert_eq!(leap, ["2024-01-30", "2024-02-29", "2024-03-30", "2024-04-30"]);
    let across = series("~ monthly from 2026-11-29 to 2027-03-29 | Rent\n    expenses:rent   $100\n    assets:bank\n");
    assert_eq!(across, ["2026-11-29", "2026-12-29", "2027-01-29", "2027-02-28", "2027-03-29"]);
}

#[test]
fn hidden_quarterly_series_counts_from_its_start() {
    let dates = series("~ quarterly from 2025-08-31 to 2026-08-31 | Tax\n    expenses:tax   $100\n    assets:bank\n");
    assert_eq!(dates, ["2025-08-31", "2025-11-30", "2026-02-28", "2026-05-31", "2026-08-31"]);
    let leap = series("~ quarterly from 2023-11-30 to 2024-11-30 | Tax\n    expenses:tax   $100\n    assets:bank\n");
    assert_eq!(leap, ["2023-11-30", "2024-02-29", "2024-05-30", "2024-08-30", "2024-11-30"]);
}

#[test]
fn hidden_every_generated_date_exists() {
    let text = "~ monthly from 2026-01-31 to 2028-12-31 | A\n    x   $1\n    y\n\n~ quarterly from 2026-03-31 to 2028-12-31 | B\n    x   $1\n    y\n";
    for transaction in Journal::parse(text).unwrap().transactions {
        assert!(Date::new(transaction.date.year, transaction.date.month, transaction.date.day).is_some(), "{} is not a date", transaction.date);
    }
}

#[test]
fn hidden_relative_months_in_a_query_clamp_too() {
    let journal = Journal::parse("2026-02-27 A\n    x   $1\n    y\n\n2026-02-28 B\n    x   $2\n    y\n\n2026-03-31 C\n    x   $3\n    y\n").unwrap();
    let rows = |query: &str, today: &str| {
        let query = Query::parse(query, date(today)).unwrap();
        export::rows(&journal, &query, Format::Csv, &Options::default()).into_iter().skip(1).filter(|row| row.contains(",x,")).map(|row| row[..10].to_string()).collect::<Vec<_>>()
    };
    assert_eq!(rows("since:-1m", "2026-03-31"), ["2026-02-28", "2026-03-31"]);
    assert_eq!(rows("since:-1m", "2026-04-30"), ["2026-03-31"]);
    assert_eq!(rows("since:-12m", "2027-02-28"), ["2026-02-28", "2026-03-31"]);
    assert_eq!(rows("since:-2w", "2026-03-31"), ["2026-03-31"]);
}
