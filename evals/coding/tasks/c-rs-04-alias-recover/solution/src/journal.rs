//! The journal file format and its parser.
//!
//! ```text
//! ; a comment
//! account assets:bank:checking
//! commodity USD
//!
//! 2026-01-05 * Coffee Shop | morning coffee   ; tag1 tag2
//!     expenses:food        $3.50
//!     assets:bank:checking
//!
//! ~ monthly from 2026-01-31 to 2026-06-30 | Rent
//!     expenses:rent        $1200.00
//!     assets:bank:checking
//! ```
//!
//! A periodic entry may be `weekly`, `monthly` or `quarterly`; a series that starts late in a month keeps its day where the month has it and uses the month's last day where it does not.
//! A `*` after the date marks a cleared transaction. The text after `|` is a note, the words after `;` are tags. A periodic entry (`~`) is expanded
//! into one transaction for each date from its start to its end.
use std::collections::{BTreeMap, BTreeSet};

use moneyfmt::parse_money;

use crate::account::Account;
use crate::dates::Date;
use crate::errors::{Error, Result};
use crate::transaction::{Posting, Transaction};

/// A parsed journal: its transactions in date order, and the accounts and currencies it declares.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Journal {
    pub transactions: Vec<Transaction>,
    pub declared_accounts: BTreeSet<Account>,
    pub declared_currencies: BTreeSet<String>,
    /// `alias NAME = ACCOUNT` lines: a posting that names the alias is booked to the account.
    pub aliases: BTreeMap<String, Account>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Step {
    Weekly,
    Monthly,
    Quarterly,
}

struct Periodic {
    step: Step,
    from: Date,
    to: Date,
}

struct Pending {
    line: usize,
    transaction: Transaction,
    periodic: Option<Periodic>,
}

impl Journal {
    /// Parses journal text; every transaction must balance.
    pub fn parse(text: &str) -> Result<Journal> {
        let mut journal = Journal::default();
        let mut pending: Option<Pending> = None;
        for (index, raw) in text.lines().enumerate() {
            let line = index + 1;
            let body = raw.split(';').next().unwrap_or("");
            if raw.trim().is_empty() || raw.trim_start().starts_with(';') {
                continue;
            }
            if raw.starts_with(' ') || raw.starts_with('\t') {
                let Some(open) = pending.as_mut() else {
                    return Err(Error::Parse { line, message: "a posting outside a transaction".into() });
                };
                open.transaction.postings.push(parse_posting(body.trim(), line, &journal.aliases)?);
                continue;
            }
            journal.finish(pending.take())?;
            let trimmed = raw.trim_end();
            if let Some(rest) = trimmed.strip_prefix("account ") {
                journal.declared_accounts.insert(Account::new(rest.split(';').next().unwrap_or("")));
            } else if let Some(rest) = trimmed.strip_prefix("commodity ") {
                journal.declared_currencies.insert(rest.trim().to_ascii_uppercase());
            } else if let Some(rest) = trimmed.strip_prefix("alias ") {
                let (name, target) = split_alias(rest, line)?;
                if journal.aliases.contains_key(&name) {
                    return Err(Error::Parse { line, message: format!("the alias {name} is already defined") });
                }
                journal.aliases.insert(name, Account::new(target));
            } else if let Some(rest) = trimmed.strip_prefix('~') {
                pending = Some(parse_periodic(rest, line)?);
            } else {
                pending = Some(parse_header(trimmed, line)?);
            }
        }
        journal.finish(pending.take())?;
        journal.transactions.sort_by_key(|t| t.date);
        Ok(journal)
    }

    fn finish(&mut self, pending: Option<Pending>) -> Result<()> {
        let Some(pending) = pending else { return Ok(()) };
        let template = pending.transaction.balanced().map_err(|error| match error {
            Error::Unbalanced { date, payee, detail } => Error::Unbalanced { date, payee, detail: format!("{detail} (line {})", pending.line) },
            other => other,
        })?;
        match pending.periodic {
            None => self.transactions.push(template),
            Some(periodic) => {
                let mut date = periodic.from;
                let mut count = 0;
                while date <= periodic.to {
                    self.transactions.push(Transaction { date, ..template.clone() });
                    count += 1;
                    date = match periodic.step {
                        Step::Weekly => date.plus_days(7),
                        Step::Monthly => step_monthly(periodic.from, date),
                        Step::Quarterly => periodic.from.plus_months(3 * count),
                    };
                }
            }
        }
        Ok(())
    }

    /// Every account the journal's postings use, sorted, without repeats.
    pub fn used_accounts(&self) -> BTreeSet<Account> {
        self.transactions.iter().flat_map(|t| t.postings.iter().map(|p| p.account.clone())).collect()
    }
}

/// The next date of a monthly series that started on `start`: one month after `current`, but on the start's day of the month when the month is long enough
/// (so a series that starts on the 31st goes 31, 28 or 29, then 31 again; it does not drift to the 28th for good).
fn step_monthly(start: Date, current: Date) -> Date {
    let (year, month) = if current.month == 12 { (current.year + 1, 1) } else { (current.year, current.month + 1) };
    let day = start.day.min(crate::dates::days_in_month(year, month));
    Date { year, month, day }
}

fn parse_header(text: &str, line: usize) -> Result<Pending> {
    let (date_text, rest) = text.split_once(' ').unwrap_or((text, ""));
    let date = Date::parse(date_text).map_err(|_| Error::Parse { line, message: format!("expected a date, found {date_text:?}") })?;
    let mut rest = rest.trim();
    let mut cleared = false;
    if let Some(after) = rest.strip_prefix('*') {
        cleared = true;
        rest = after.trim_start();
    }
    let tags = tags_of(text);
    let rest = rest.split(';').next().unwrap_or("").trim();
    let (payee, note) = match rest.split_once('|') {
        Some((payee, note)) => (payee.trim(), note.trim()),
        None => (rest, ""),
    };
    if payee.is_empty() {
        return Err(Error::Parse { line, message: "a transaction needs a payee".into() });
    }
    Ok(Pending {
        line,
        transaction: Transaction { date, cleared, payee: payee.to_string(), note: note.to_string(), tags, postings: vec![] },
        periodic: None,
    })
}

fn tags_of(text: &str) -> Vec<String> {
    text.split_once(';').map(|(_, tags)| tags.split_whitespace().map(str::to_string).collect()).unwrap_or_default()
}

fn parse_periodic(text: &str, line: usize) -> Result<Pending> {
    let bad = |message: &str| Error::Parse { line, message: message.to_string() };
    let (spec, payee) = text.split_once('|').map(|(a, b)| (a, b.trim())).unwrap_or((text, "periodic"));
    let words: Vec<&str> = spec.split_whitespace().collect();
    let step = match words.first().copied() {
        Some("weekly") => Step::Weekly,
        Some("monthly") => Step::Monthly,
        Some("quarterly") => Step::Quarterly,
        _ => return Err(bad("a periodic entry is `~ weekly`, `~ monthly` or `~ quarterly`, then `from DATE to DATE`")),
    };
    let (Some(from), Some(to)) = (words.iter().position(|w| *w == "from"), words.iter().position(|w| *w == "to")) else {
        return Err(bad("a periodic entry needs `from DATE to DATE`"));
    };
    let from = Date::parse(words.get(from + 1).copied().unwrap_or("")).map_err(|_| bad("the start of a periodic entry is not a date"))?;
    let to = Date::parse(words.get(to + 1).copied().unwrap_or("")).map_err(|_| bad("the end of a periodic entry is not a date"))?;
    Ok(Pending {
        line,
        transaction: Transaction { date: from, cleared: false, payee: payee.to_string(), note: String::new(), tags: vec![], postings: vec![] },
        periodic: Some(Periodic { step, from, to }),
    })
}

/// Reads the `NAME = ACCOUNT` of an alias line: a name without spaces or colons, and an account.
fn split_alias(text: &str, line: usize) -> Result<(String, &str)> {
    let bad = || Error::Parse { line, message: "an alias is `alias NAME = ACCOUNT`".into() };
    let (name, target) = text.split_once('=').ok_or_else(bad)?;
    let (name, target) = (name.trim(), target.trim());
    if name.is_empty() || target.is_empty() || name.contains([' ', ':']) {
        return Err(bad());
    }
    Ok((name.to_string(), target))
}

fn parse_posting(text: &str, line: usize, aliases: &BTreeMap<String, Account>) -> Result<Posting> {
    let (account, amount) = match text.find("  ").or_else(|| text.find('\t')) {
        Some(at) => (&text[..at], text[at..].trim()),
        None => (text, ""),
    };
    if account.is_empty() {
        return Err(Error::Parse { line, message: "a posting needs an account".into() });
    }
    let amount = if amount.is_empty() {
        None
    } else {
        Some(parse_money(amount).map_err(|error| Error::Parse { line, message: error.to_string() })?)
    };
    let account = aliases.get(account.trim()).cloned().unwrap_or_else(|| Account::new(account));
    Ok(Posting { account, amount })
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = "account assets:bank\ncommodity USD\n\n2026-01-05 * Coffee Shop | morning   ; food daily\n    expenses:food    $3.50\n    assets:bank\n";

    #[test]
    fn parses_a_transaction() {
        let journal = Journal::parse(SAMPLE).unwrap();
        let t = &journal.transactions[0];
        assert_eq!((t.payee.as_str(), t.note.as_str(), t.cleared), ("Coffee Shop", "morning", true));
        assert_eq!(t.tags, ["food", "daily"]);
        assert_eq!(t.postings[1].amount, Some(amount!(-350, "USD")));
        assert!(journal.declared_accounts.contains(&Account::new("assets:bank")));
    }

    #[test]
    fn rejects_an_unbalanced_transaction_with_its_line() {
        let error = Journal::parse("2026-01-05 Shop\n    a   $5\n    b   $-4\n").unwrap_err();
        assert!(error.to_string().contains("(line 1)"), "{error}");
    }

    #[test]
    fn weekly_series() {
        let journal = Journal::parse("~ weekly from 2026-01-01 to 2026-01-22 | Allowance\n    expenses:kids   $5\n    assets:cash\n").unwrap();
        let dates: Vec<String> = journal.transactions.iter().map(|t| t.date.to_string()).collect();
        assert_eq!(dates, ["2026-01-01", "2026-01-08", "2026-01-15", "2026-01-22"]);
    }

    #[test]
    fn monthly_series_keeps_its_day_when_it_can() {
        let journal = Journal::parse("~ monthly from 2026-01-31 to 2026-05-31 | Rent\n    expenses:rent   $100\n    assets:bank\n").unwrap();
        let dates: Vec<String> = journal.transactions.iter().map(|t| t.date.to_string()).collect();
        assert_eq!(dates, ["2026-01-31", "2026-02-28", "2026-03-31", "2026-04-30", "2026-05-31"]);
    }

    #[test]
    fn quarterly_series_counts_from_the_start() {
        let journal = Journal::parse("~ quarterly from 2026-01-31 to 2027-01-31 | Tax\n    expenses:tax   $100\n    assets:bank\n").unwrap();
        let dates: Vec<String> = journal.transactions.iter().map(|t| t.date.to_string()).collect();
        assert_eq!(dates, ["2026-01-31", "2026-04-30", "2026-07-31", "2026-10-31", "2027-01-31"]);
    }

    #[test]
    fn errors_name_their_line() {
        assert!(Journal::parse("    orphan   $1\n").unwrap_err().to_string().starts_with("line 1:"));
        assert!(Journal::parse("2026-13-01 Shop\n").is_err());
    }
}
