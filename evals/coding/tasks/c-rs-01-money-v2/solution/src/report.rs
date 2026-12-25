//! Reports: the balance of every account, the register of one query, and totals by month.
use std::collections::BTreeMap;

use moneyfmt::{Currency, Mark, Money};

use crate::account::Account;
use crate::dates::Date;
use crate::filters::Query;
use crate::journal::Journal;

/// The mark a settings character stands for: `,` is a comma, anything else a dot.
pub fn mark(decimal_mark: char) -> Mark {
    if decimal_mark == ',' {
        Mark::Comma
    } else {
        Mark::Dot
    }
}

/// An amount from the currency code kept in a total.
fn money(minor: i64, code: &str) -> Money {
    Money::from_minor(minor, Currency::new(code).expect("a code kept from an amount"))
}

/// What a report is allowed to show.
#[derive(Clone, Debug)]
pub struct Options {
    /// Cut accounts to this many path segments (0 shows them whole).
    pub depth: usize,
    /// The decimal mark of amounts: `.` or `,`.
    pub decimal_mark: char,
}

impl Default for Options {
    fn default() -> Self {
        Options { depth: 0, decimal_mark: '.' }
    }
}

/// The balance of each account (and of the accounts above it) for the postings a query selects, as `name  amounts` lines in account order.
pub fn balance(journal: &Journal, query: &Query, options: &Options) -> Vec<String> {
    let mut totals: BTreeMap<Account, BTreeMap<String, i64>> = BTreeMap::new();
    for transaction in journal.transactions.iter().filter(|t| query.transaction_matches(t)) {
        for posting in transaction.postings.iter().filter(|p| query.posting_matches(p)) {
            let Some(amount) = &posting.amount else { continue };
            let account = if options.depth > 0 { posting.account.truncated(options.depth) } else { posting.account.clone() };
            for parent in account.lineage() {
                *totals.entry(parent).or_default().entry(amount.currency().to_string()).or_insert(0) += amount.minor();
            }
        }
    }
    let mut lines = Vec::new();
    for (account, sums) in &totals {
        if options.depth > 0 && account.depth() > options.depth {
            continue;
        }
        let shown: Vec<String> = sums.iter().filter(|(_, cents)| **cents != 0).map(|(currency, cents)| money(*cents, currency).format(mark(options.decimal_mark))).collect();
        if !shown.is_empty() {
            lines.push(format!("{:<32}{}", account.as_str(), shown.join(", ")));
        }
    }
    lines
}

/// One line for each posting a query selects, with the running total of its currency.
pub fn register(journal: &Journal, query: &Query, options: &Options) -> Vec<String> {
    let mut running: BTreeMap<String, i64> = BTreeMap::new();
    let mut lines = Vec::new();
    for transaction in journal.transactions.iter().filter(|t| query.transaction_matches(t)) {
        for posting in transaction.postings.iter().filter(|p| query.posting_matches(p)) {
            let Some(amount) = &posting.amount else { continue };
            let total = running.entry(amount.currency().to_string()).or_insert(0);
            *total += amount.minor();
            lines.push(format!(
                "{} {:<24} {:<28} {:>16} {:>18}",
                transaction.date,
                clip(&transaction.payee, 24),
                clip(posting.account.as_str(), 28),
                amount.format(mark(options.decimal_mark)),
                money(*total, amount.currency().code()).format(mark(options.decimal_mark)),
            ));
        }
    }
    lines
}

fn clip(text: &str, width: usize) -> String {
    if text.chars().count() <= width {
        text.to_string()
    } else {
        format!("{}~", text.chars().take(width - 1).collect::<String>())
    }
}

/// Income and expense totals for each calendar month a query touches: `YYYY-MM  income  expenses  net`, in USD only (other currencies are left out).
pub fn monthly(journal: &Journal, query: &Query, options: &Options) -> Vec<String> {
    let mut months: BTreeMap<(i32, u32), (i64, i64)> = BTreeMap::new();
    for transaction in journal.transactions.iter().filter(|t| query.transaction_matches(t)) {
        for posting in transaction.postings.iter().filter(|p| query.posting_matches(p)) {
            let Some(amount) = posting.amount.as_ref().filter(|a| a.currency() == Currency::USD) else { continue };
            let entry = months.entry((transaction.date.year, transaction.date.month)).or_insert((0, 0));
            match posting.account.kind() {
                crate::account::Kind::Income => entry.0 += -amount.minor(),
                crate::account::Kind::Expense => entry.1 += amount.minor(),
                _ => {}
            }
        }
    }
    months
        .into_iter()
        .map(|((year, month), (income, expenses))| {
            let end = Date { year, month, day: 1 }.month_end();
            format!(
                "{year:04}-{month:02} (to {end})  {:>14}  {:>14}  {:>14}",
                Money::from_minor(income, Currency::USD).format(mark(options.decimal_mark)),
                Money::from_minor(expenses, Currency::USD).format(mark(options.decimal_mark)),
                Money::from_minor(income - expenses, Currency::USD).format(mark(options.decimal_mark)),
            )
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const TEXT: &str = "2026-01-05 Employer\n    assets:bank   $2000\n    income:salary\n\n2026-01-09 Shop | food\n    expenses:food   $30\n    assets:bank\n\n2026-02-02 Shop\n    expenses:food   $20\n    assets:bank\n";

    fn journal() -> Journal {
        Journal::parse(TEXT).unwrap()
    }

    fn query(text: &str) -> Query {
        Query::parse(text, Date::new(2026, 3, 1).unwrap()).unwrap()
    }

    #[test]
    fn balance_rolls_up() {
        let lines = balance(&journal(), &query(""), &Options::default());
        assert!(lines.iter().any(|l| l.starts_with("assets ") && l.contains("1,950.00 USD")), "{lines:?}");
        assert!(lines.iter().any(|l| l.starts_with("expenses:food") && l.contains("50.00 USD")));
    }

    #[test]
    fn depth_cuts_accounts() {
        let lines = balance(&journal(), &query(""), &Options { depth: 1, decimal_mark: '.' });
        assert_eq!(lines.len(), 3, "{lines:?}");
    }

    #[test]
    fn european_marks() {
        let lines = balance(&journal(), &query("acct:income"), &Options { depth: 0, decimal_mark: ',' });
        assert!(lines[0].contains("-2.000,00 USD"), "{lines:?}");
    }

    #[test]
    fn register_runs_a_total() {
        let lines = register(&journal(), &query("acct:expenses"), &Options::default());
        assert_eq!(lines.len(), 2);
        assert!(lines[1].ends_with("50.00 USD"), "{}", lines[1]);
    }

    #[test]
    fn monthly_totals() {
        let lines = monthly(&journal(), &query(""), &Options::default());
        assert_eq!(lines.len(), 2);
        assert!(lines[0].starts_with("2026-01 (to 2026-01-31)") && lines[0].contains("2,000.00 USD") && lines[0].contains("1,970.00 USD"), "{lines:?}");
    }
}
