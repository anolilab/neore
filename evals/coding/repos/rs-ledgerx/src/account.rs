//! Account names: `assets:bank:checking` is an account under `assets:bank` under `assets`.
use std::fmt;

/// A colon-separated account path.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Account(String);

impl Account {
    /// An account from its path; surrounding spaces are dropped.
    pub fn new(path: &str) -> Account {
        Account(path.trim().to_string())
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// The names that make up the path, outermost first.
    pub fn segments(&self) -> Vec<&str> {
        self.0.split(':').collect()
    }

    pub fn depth(&self) -> usize {
        self.segments().len()
    }

    /// This account and every account above it: `a:b:c` gives `a`, `a:b`, `a:b:c`.
    pub fn lineage(&self) -> Vec<Account> {
        let segments = self.segments();
        (1..=segments.len()).map(|n| Account(segments[..n].join(":"))).collect()
    }

    /// The path cut to its first `depth` names.
    pub fn truncated(&self, depth: usize) -> Account {
        let segments = self.segments();
        Account(segments[..depth.min(segments.len())].join(":"))
    }

    /// Whether this account is `prefix` itself or below it.
    pub fn is_under(&self, prefix: &str) -> bool {
        self.0 == prefix || self.0.starts_with(&format!("{prefix}:"))
    }

    /// The first segment tells what kind of account it is.
    pub fn kind(&self) -> Kind {
        match self.segments()[0].to_ascii_lowercase().as_str() {
            "assets" | "asset" => Kind::Asset,
            "liabilities" | "liability" => Kind::Liability,
            "income" | "revenue" => Kind::Income,
            "expenses" | "expense" => Kind::Expense,
            "equity" => Kind::Equity,
            _ => Kind::Other,
        }
    }
}

impl fmt::Display for Account {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Asset,
    Liability,
    Income,
    Expense,
    Equity,
    Other,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lineage_and_truncation() {
        let a = Account::new(" assets:bank:checking ");
        assert_eq!(a.lineage().iter().map(Account::as_str).collect::<Vec<_>>(), ["assets", "assets:bank", "assets:bank:checking"]);
        assert_eq!(a.truncated(2).as_str(), "assets:bank");
        assert_eq!(a.truncated(9), a);
        assert_eq!(a.depth(), 3);
    }

    #[test]
    fn under_is_a_path_prefix() {
        let a = Account::new("assets:bank");
        assert!(a.is_under("assets") && a.is_under("assets:bank"));
        assert!(!a.is_under("assets:ban") && !Account::new("assetsx").is_under("assets"));
    }

    #[test]
    fn kinds() {
        assert_eq!(Account::new("Expenses:food").kind(), Kind::Expense);
        assert_eq!(Account::new("misc").kind(), Kind::Other);
    }
}
