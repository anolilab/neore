//! The query language of `--query`: words that narrow a report.
//!
//! ```text
//! acct:expenses          postings under an account (a path prefix)
//! payee:coffee           transactions whose payee contains the text, ignoring case
//! tag:food               transactions carrying a tag
//! date:2026-01-01..2026-03-31   a range of dates, either end may be empty
//! since:-3m              from the same day of the month three months before today, up to today
//! cleared:yes|no         only cleared (or only pending) transactions
//! ```
//! Words are combined with AND. A word with no `name:` is a payee search.
use crate::dates::{days_in_month, Date};
use crate::errors::{Error, Result};
use crate::transaction::{Posting, Transaction};

/// A parsed query.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Query {
    accounts: Vec<String>,
    payees: Vec<String>,
    tags: Vec<String>,
    from: Option<Date>,
    to: Option<Date>,
    cleared: Option<bool>,
}

impl Query {
    /// Parses the words of a query; `today` is what relative dates count from.
    pub fn parse(text: &str, today: Date) -> Result<Query> {
        let mut query = Query::default();
        for word in text.split_whitespace() {
            match word.split_once(':') {
                Some(("acct", value)) => query.accounts.push(value.to_string()),
                Some(("payee", value)) => query.payees.push(value.to_ascii_lowercase()),
                Some(("tag", value)) => query.tags.push(value.to_string()),
                Some(("cleared", "yes")) => query.cleared = Some(true),
                Some(("cleared", "no")) => query.cleared = Some(false),
                Some(("date", range)) => {
                    let (from, to) = range.split_once("..").ok_or_else(|| Error::Usage(format!("a date range is FROM..TO: {range}")))?;
                    if !from.is_empty() {
                        query.from = Some(Date::parse(from)?);
                    }
                    if !to.is_empty() {
                        query.to = Some(Date::parse(to)?);
                    }
                }
                Some(("since", relative)) => {
                    query.from = Some(relative_start(relative, today)?);
                    query.to = Some(today);
                }
                Some((name, _)) => return Err(Error::Usage(format!("unknown query word {name}:"))),
                None => query.payees.push(word.to_ascii_lowercase()),
            }
        }
        Ok(query)
    }

    /// Whether the transaction passes the date, payee, tag and cleared words (the account words select postings, see [`Query::posting_matches`]).
    pub fn transaction_matches(&self, transaction: &Transaction) -> bool {
        self.from.is_none_or(|from| transaction.date >= from)
            && self.to.is_none_or(|to| transaction.date <= to)
            && self.cleared.is_none_or(|cleared| transaction.cleared == cleared)
            && self.payees.iter().all(|payee| transaction.payee.to_ascii_lowercase().contains(payee))
            && self.tags.iter().all(|tag| transaction.tags.contains(tag))
    }

    /// Whether the posting's account is under every account word (with none, every posting matches).
    pub fn posting_matches(&self, posting: &Posting) -> bool {
        self.accounts.iter().all(|prefix| posting.account.is_under(prefix))
    }
}

/// `-3m` is three months before `today`, `-2w` two weeks, `-10d` ten days; the day of the month is kept when the earlier month has it.
fn relative_start(text: &str, today: Date) -> Result<Date> {
    let bad = || Error::Usage(format!("a relative date looks like -3m, -2w or -10d: {text}"));
    let body = text.strip_prefix('-').ok_or_else(bad)?;
    let unit = body.chars().last().ok_or_else(bad)?;
    let count: i32 = body[..body.len() - 1].parse().map_err(|_| bad())?;
    match unit {
        'd' => Ok(today.plus_days(-i64::from(count))),
        'w' => Ok(today.plus_days(-7 * i64::from(count))),
        'm' => Ok(months_back(today, count)),
        _ => Err(bad()),
    }
}

fn months_back(today: Date, months: i32) -> Date {
    let index = today.year * 12 + (today.month as i32 - 1) - months;
    let year = index.div_euclid(12);
    let month = index.rem_euclid(12) as u32 + 1;
    Date { year, month, day: today.day.min(days_in_month(year, month)) }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn today() -> Date {
        Date::new(2026, 5, 31).unwrap()
    }

    fn tx(date: &str, payee: &str, tags: &[&str], cleared: bool) -> Transaction {
        Transaction {
            date: Date::parse(date).unwrap(),
            cleared,
            payee: payee.into(),
            note: String::new(),
            tags: tags.iter().map(|t| t.to_string()).collect(),
            postings: vec![posting!("expenses:food", usd!(1)), posting!("assets:cash", usd!(-1))],
        }
    }

    #[test]
    fn words_combine_with_and() {
        let q = Query::parse("coffee tag:food cleared:yes", today()).unwrap();
        assert!(q.transaction_matches(&tx("2026-01-01", "Coffee Shop", &["food"], true)));
        assert!(!q.transaction_matches(&tx("2026-01-01", "Coffee Shop", &["food"], false)));
        assert!(!q.transaction_matches(&tx("2026-01-01", "Bakery", &["food"], true)));
    }

    #[test]
    fn date_ranges_may_be_open() {
        let q = Query::parse("date:2026-02-01..", today()).unwrap();
        assert!(q.transaction_matches(&tx("2026-02-01", "x", &[], true)));
        assert!(!q.transaction_matches(&tx("2026-01-31", "x", &[], true)));
        assert!(Query::parse("date:2026-02-01", today()).is_err());
    }

    #[test]
    fn account_words_select_postings() {
        let q = Query::parse("acct:expenses", today()).unwrap();
        let t = tx("2026-01-01", "x", &[], true);
        assert!(q.posting_matches(&t.postings[0]) && !q.posting_matches(&t.postings[1]));
    }

    #[test]
    fn relative_starts() {
        assert_eq!(relative_start("-10d", today()).unwrap(), Date::new(2026, 5, 21).unwrap());
        assert_eq!(relative_start("-2w", today()).unwrap(), Date::new(2026, 5, 17).unwrap());
        assert_eq!(relative_start("-3m", today()).unwrap(), Date::new(2026, 2, 28).unwrap());
        assert_eq!(relative_start("-6m", today()).unwrap(), Date::new(2025, 11, 30).unwrap());
        assert!(relative_start("3m", today()).is_err() && relative_start("-3y", today()).is_err());
    }

    #[test]
    fn unknown_words_are_errors() {
        assert!(Query::parse("colour:red", today()).is_err());
    }
}
