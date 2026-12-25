//! Shorthands for building amounts and postings in code and tests.

/// `usd!(12, 50)` is 12.50 USD; `usd!(3)` is 3.00 USD; `amount!(500, "EUR")` is 5.00 EUR.
#[macro_export]
macro_rules! usd {
    ($whole:expr) => {
        moneyfmt::Money::from_minor(($whole as i64) * 100, moneyfmt::Currency::USD)
    };
    ($whole:expr, $cents:expr) => {
        moneyfmt::Money::from_minor(($whole as i64) * 100 + ($cents as i64), moneyfmt::Currency::USD)
    };
}

/// An amount in cents of any currency: `amount!(500, "EUR")`.
#[macro_export]
macro_rules! amount {
    ($cents:expr, $currency:expr) => {
        moneyfmt::Money::from_minor($cents as i64, moneyfmt::Currency::new($currency).expect("a three-letter currency code"))
    };
}

/// A posting: `posting!("expenses:food", usd!(3, 50))`, or `posting!("assets:cash")` for the one that takes the balance.
#[macro_export]
macro_rules! posting {
    ($account:expr, $amount:expr) => {
        $crate::transaction::Posting { account: $crate::account::Account::new($account), amount: Some($amount) }
    };
    ($account:expr) => {
        $crate::transaction::Posting { account: $crate::account::Account::new($account), amount: None }
    };
}
