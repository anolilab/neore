//! `ledgerx check`: reads the journal and reports what is wrong with it.
use crate::journal::Journal;

/// The problems found in a journal that already parsed (every transaction in it balances). With `strict`, an account that no `account` line declares is a problem too.
pub fn problems(journal: &Journal, strict: bool) -> Vec<String> {
    let mut found = Vec::new();
    for transaction in &journal.transactions {
        for posting in &transaction.postings {
            if strict && !journal.declared_accounts.contains(&posting.account) {
                found.push(format!("{} {}: the account {} is not declared", transaction.date, transaction.payee, posting.account));
            }
            if let Some(amount) = &posting.amount {
                if !journal.declared_currencies.is_empty() && !journal.declared_currencies.contains(amount.currency().code()) {
                    found.push(format!("{} {}: the currency {} is not declared", transaction.date, transaction.payee, amount.currency()));
                }
            }
        }
    }
    found.sort();
    found.dedup();
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strict_wants_declared_accounts() {
        let text = "account assets:bank\n\n2026-01-01 Shop\n    expenses:food   $5\n    assets:bank\n";
        let journal = Journal::parse(text).unwrap();
        assert!(problems(&journal, false).is_empty());
        assert_eq!(problems(&journal, true), ["2026-01-01 Shop: the account expenses:food is not declared"]);
    }

    #[test]
    fn declared_currencies_are_enforced() {
        let journal = Journal::parse("commodity USD\n\n2026-01-01 Shop\n    a   5 EUR\n    b   -5 EUR\n").unwrap();
        assert_eq!(problems(&journal, false).len(), 1);
    }
}
