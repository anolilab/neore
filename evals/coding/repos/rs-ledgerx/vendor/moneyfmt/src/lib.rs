//! Money amounts for bookkeeping tools: a minor-unit count with a currency code, parsing, and formatting. Version 1.
use std::fmt;

/// An amount in cents of one currency.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Money {
    /// Hundredths of the currency unit.
    pub cents: i64,
    /// A three-letter code such as `USD`.
    pub currency: String,
}

/// Returned when two amounts of different currencies are combined.
#[derive(Debug, PartialEq, Eq)]
pub struct Mismatch {
    pub left: String,
    pub right: String,
}

impl fmt::Display for Mismatch {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "cannot combine {} with {}", self.left, self.right)
    }
}

impl std::error::Error for Mismatch {}

/// Returned by [`parse_money`].
#[derive(Debug, PartialEq, Eq)]
pub enum ParseError {
    Empty,
    BadNumber(String),
    BadCurrency(String),
}

impl fmt::Display for ParseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ParseError::Empty => write!(f, "empty amount"),
            ParseError::BadNumber(text) => write!(f, "not a number: {text}"),
            ParseError::BadCurrency(text) => write!(f, "not a currency: {text}"),
        }
    }
}

impl std::error::Error for ParseError {}

impl Money {
    /// An amount of `cents` in `currency`.
    pub fn new(cents: i64, currency: &str) -> Money {
        Money { cents, currency: currency.to_ascii_uppercase() }
    }

    /// Zero of a currency.
    pub fn zero(currency: &str) -> Money {
        Money::new(0, currency)
    }

    /// The sum of two amounts of the same currency.
    pub fn add(&self, other: &Money) -> Result<Money, Mismatch> {
        if self.currency != other.currency {
            return Err(Mismatch { left: self.currency.clone(), right: other.currency.clone() });
        }
        Ok(Money { cents: self.cents + other.cents, currency: self.currency.clone() })
    }

    /// The same amount with the opposite sign.
    pub fn negate(&self) -> Money {
        Money { cents: -self.cents, currency: self.currency.clone() }
    }

    pub fn is_zero(&self) -> bool {
        self.cents == 0
    }
}

/// Formats an amount as `1,234.50 USD`; `mark` is the decimal mark (`.` or `,`) and the thousands separator is the other one.
pub fn format_money(money: &Money, mark: char) -> String {
    let group = if mark == ',' { '.' } else { ',' };
    let sign = if money.cents < 0 { "-" } else { "" };
    let abs = money.cents.unsigned_abs();
    let (whole, fraction) = (abs / 100, abs % 100);
    let digits = whole.to_string();
    let mut grouped = String::new();
    for (index, digit) in digits.chars().enumerate() {
        if index > 0 && (digits.len() - index) % 3 == 0 {
            grouped.push(group);
        }
        grouped.push(digit);
    }
    format!("{sign}{grouped}{mark}{fraction:02} {}", money.currency)
}

/// Reads `12.50`, `-3`, `$12.50`, `12.50 USD` or `1,234.5 EUR`; a bare number or a `$` amount is in USD.
pub fn parse_money(text: &str) -> Result<Money, ParseError> {
    let text = text.trim();
    if text.is_empty() {
        return Err(ParseError::Empty);
    }
    let (number, currency) = match text.rsplit_once(' ') {
        Some((number, code)) if code.chars().all(|c| c.is_ascii_alphabetic()) => {
            if code.len() != 3 {
                return Err(ParseError::BadCurrency(code.to_string()));
            }
            (number.trim(), code.to_ascii_uppercase())
        }
        _ => (text, "USD".to_string()),
    };
    let number = number.strip_prefix('$').unwrap_or(number);
    let negative = number.starts_with('-');
    let number = number.trim_start_matches('-').replace(',', "");
    let (whole, fraction) = number.split_once('.').unwrap_or((number.as_str(), ""));
    if whole.is_empty() && fraction.is_empty() || fraction.len() > 2 {
        return Err(ParseError::BadNumber(text.to_string()));
    }
    let whole: i64 = if whole.is_empty() { 0 } else { whole.parse().map_err(|_| ParseError::BadNumber(text.to_string()))? };
    let fraction: i64 = if fraction.is_empty() { 0 } else { format!("{fraction:0<2}").parse().map_err(|_| ParseError::BadNumber(text.to_string()))? };
    let cents = whole * 100 + fraction;
    Ok(Money { cents: if negative { -cents } else { cents }, currency })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip() {
        let m = parse_money("1,234.50 eur").unwrap();
        assert_eq!(m, Money::new(123_450, "EUR"));
        assert_eq!(format_money(&m, '.'), "1,234.50 EUR");
        assert_eq!(format_money(&m, ','), "1.234,50 EUR");
    }

    #[test]
    fn bare_numbers_are_dollars() {
        assert_eq!(parse_money("$5").unwrap(), Money::new(500, "USD"));
        assert_eq!(parse_money("-0.5").unwrap(), Money::new(-50, "USD"));
    }

    #[test]
    fn bad_input() {
        assert_eq!(parse_money(""), Err(ParseError::Empty));
        assert!(matches!(parse_money("12.345"), Err(ParseError::BadNumber(_))));
        assert!(matches!(parse_money("5 EURO"), Err(ParseError::BadCurrency(_))));
    }

    #[test]
    fn mismatch() {
        assert!(Money::new(1, "USD").add(&Money::new(1, "EUR")).is_err());
        assert_eq!(Money::new(5, "USD").add(&Money::new(7, "USD")).unwrap().cents, 12);
    }
}
