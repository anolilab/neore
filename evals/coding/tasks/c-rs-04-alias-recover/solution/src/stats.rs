//! `ledgerx stats`: a few counts about the transactions a query selects.
use std::collections::BTreeSet;

use crate::dates::Date;
use crate::filters::Query;
use crate::journal::Journal;

/// The lines of the report: transactions, postings, accounts, currencies, and the first and last date (`-` when nothing is selected).
pub fn lines(journal: &Journal, query: &Query) -> Vec<String> {
    let mut transactions = 0;
    let mut postings = 0;
    let mut accounts = BTreeSet::new();
    let mut currencies = BTreeSet::new();
    let mut first = None;
    let mut last = None;
    for transaction in journal.transactions.iter().filter(|t| query.transaction_matches(t)) {
        let selected: Vec<_> = transaction.postings.iter().filter(|p| query.posting_matches(p)).collect();
        if selected.is_empty() {
            continue;
        }
        transactions += 1;
        postings += selected.len();
        first = Some(first.map_or(transaction.date, |d: Date| d.min(transaction.date)));
        last = Some(last.map_or(transaction.date, |d: Date| d.max(transaction.date)));
        for posting in selected {
            accounts.insert(posting.account.clone());
            if let Some(amount) = &posting.amount {
                currencies.insert(amount.currency.clone());
            }
        }
    }
    let date = |date: Option<Date>| date.map_or("-".to_string(), |d| d.to_string());
    let currencies = if currencies.is_empty() { "-".to_string() } else { currencies.into_iter().collect::<Vec<_>>().join(", ") };
    vec![
        format!("transactions: {transactions}"),
        format!("postings: {postings}"),
        format!("accounts: {}", accounts.len()),
        format!("currencies: {currencies}"),
        format!("first: {}", date(first)),
        format!("last: {}", date(last)),
    ]
}
