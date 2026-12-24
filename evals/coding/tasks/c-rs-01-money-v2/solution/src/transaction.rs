//! Transactions and their balance rule: the amounts of every currency add up to zero.
use std::collections::BTreeMap;

use moneyfmt::{Currency, Mark, Money};

use crate::account::Account;
use crate::dates::Date;
use crate::errors::{Error, Result};

/// One line of a transaction. An amount of `None` takes whatever balances the others (at most one per transaction).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Posting {
    pub account: Account,
    pub amount: Option<Money>,
}

/// A dated transaction.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Transaction {
    pub date: Date,
    pub cleared: bool,
    pub payee: String,
    pub note: String,
    pub tags: Vec<String>,
    pub postings: Vec<Posting>,
}

impl Transaction {
    /// Fills in the posting that has no amount and checks that every currency sums to zero.
    pub fn balanced(mut self) -> Result<Transaction> {
        let mut sums: BTreeMap<String, i64> = BTreeMap::new();
        let mut open: Option<usize> = None;
        for (index, posting) in self.postings.iter().enumerate() {
            match &posting.amount {
                Some(amount) => {
                    let total = sums.entry(amount.currency().to_string()).or_insert(0);
                    *total += amount.minor();
                }
                None if open.is_some() => return Err(self.unbalanced("more than one posting has no amount")),
                None => open = Some(index),
            }
        }
        if self.postings.len() < 2 {
            return Err(self.unbalanced("a transaction needs at least two postings"));
        }
        if let Some(index) = open {
            let remaining: Vec<(String, i64)> = sums.iter().filter(|(_, cents)| **cents != 0).map(|(c, v)| (c.clone(), *v)).collect();
            match remaining.as_slice() {
                [] => return Err(self.unbalanced("the posting without an amount has nothing to balance")),
                [(currency, cents)] => {
                    self.postings[index].amount = Some(Money::from_minor(-cents, Currency::new(currency).expect("a code kept from an amount")));
                    sums.insert(currency.clone(), 0);
                }
                _ => return Err(self.unbalanced("the posting without an amount cannot balance two currencies")),
            }
        }
        if let Some((currency, cents)) = sums.iter().find(|(_, cents)| **cents != 0) {
            let sum = Money::from_minor(*cents, Currency::new(currency).expect("a code kept from an amount"));
            return Err(self.unbalanced(&format!("does not balance, off by {}", sum.format(Mark::Dot))));
        }
        Ok(self)
    }

    fn unbalanced(&self, detail: &str) -> Error {
        Error::Unbalanced { date: self.date.to_string(), payee: self.payee.clone(), detail: detail.to_string() }
    }

    /// The postings' accounts, in order, without repeats.
    pub fn accounts(&self) -> Vec<&Account> {
        let mut seen: Vec<&Account> = Vec::new();
        for posting in &self.postings {
            if !seen.contains(&&posting.account) {
                seen.push(&posting.account);
            }
        }
        seen
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tx(postings: Vec<Posting>) -> Transaction {
        Transaction { date: Date::new(2026, 1, 5).unwrap(), cleared: true, payee: "Shop".into(), note: String::new(), tags: vec![], postings }
    }

    #[test]
    fn fills_the_open_posting() {
        let done = tx(vec![posting!("expenses:food", usd!(3, 50)), posting!("assets:cash")]).balanced().unwrap();
        assert_eq!(done.postings[1].amount, Some(amount!(-350, "USD")));
    }

    #[test]
    fn refuses_imbalance() {
        let error = tx(vec![posting!("a", usd!(5)), posting!("b", usd!(-4))]).balanced().unwrap_err();
        assert!(error.to_string().contains("off by 1.00 USD"), "{error}");
    }

    #[test]
    fn refuses_two_open_postings_and_single_postings() {
        assert!(tx(vec![posting!("a"), posting!("b")]).balanced().is_err());
        assert!(tx(vec![posting!("a", usd!(0))]).balanced().is_err());
    }

    #[test]
    fn balances_each_currency_alone() {
        let ok = tx(vec![posting!("a", usd!(5)), posting!("b", usd!(-5)), posting!("c", amount!(700, "EUR")), posting!("d", amount!(-700, "EUR"))]);
        assert!(ok.balanced().is_ok());
    }
}
