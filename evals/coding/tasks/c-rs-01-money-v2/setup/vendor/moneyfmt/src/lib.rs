//! Money amounts for bookkeeping tools: a minor-unit count with a currency, parsing, and formatting. Version 2.
//!
//! Changes from version 1: the fields are private (`minor()` and `currency()`), a currency is a `Currency` value instead of a string, `Money::new` is
//! `Money::from_minor`, `add` is `checked_add`, `negate` is `negated`, `parse_money` is `Money::parse` and `format_money` is `Money::format` taking a `Mark`.
use std::fmt;

/// A three-letter currency code.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Currency([u8; 3]);

impl Currency {
    /// US dollars.
    pub const USD: Currency = Currency(*b"USD");

    /// A currency from its code; the case does not matter.
    pub fn new(code: &str) -> Result<Currency, ParseError> {
        let bytes = code.as_bytes();
        if bytes.len() != 3 || !bytes.iter().all(u8::is_ascii_alphabetic) {
            return Err(ParseError::BadCurrency(code.to_string()));
        }
        Ok(Currency([bytes[0].to_ascii_uppercase(), bytes[1].to_ascii_uppercase(), bytes[2].to_ascii_uppercase()]))
    }

    /// The upper-case code.
    pub fn code(&self) -> &str {
        std::str::from_utf8(&self.0).expect("a currency holds ASCII letters")
    }
}

impl fmt::Display for Currency {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code())
    }
}

/// The decimal mark of a formatted amount; the thousands separator is the other one.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mark {
    Dot,
    Comma,
}

impl Mark {
    pub fn decimal(self) -> char {
        match self {
            Mark::Dot => '.',
            Mark::Comma => ',',
        }
    }

    pub fn group(self) -> char {
        match self {
            Mark::Dot => ',',
            Mark::Comma => '.',
        }
    }
}

/// An amount of one currency, in hundredths of its unit.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Money {
    minor: i64,
    currency: Currency,
}

/// Returned when two amounts of different currencies are combined.
#[derive(Debug, PartialEq, Eq)]
pub struct Mismatch {
    pub left: Currency,
    pub right: Currency,
}

impl fmt::Display for Mismatch {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "cannot combine {} with {}", self.left, self.right)
    }
}

impl std::error::Error for Mismatch {}

/// Returned by [`Money::parse`] and [`Currency::new`].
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
    /// An amount of `minor` hundredths in `currency`.
    pub fn from_minor(minor: i64, currency: Currency) -> Money {
        Money { minor, currency }
    }

    /// Zero of a currency.
    pub fn zero(currency: Currency) -> Money {
        Money::from_minor(0, currency)
    }

    pub fn minor(&self) -> i64 {
        self.minor
    }

    pub fn currency(&self) -> Currency {
        self.currency
    }

    /// The sum of two amounts of the same currency.
    pub fn checked_add(&self, other: &Money) -> Result<Money, Mismatch> {
        if self.currency != other.currency {
            return Err(Mismatch { left: self.currency, right: other.currency });
        }
        Ok(Money { minor: self.minor + other.minor, currency: self.currency })
    }

    /// The same amount with the opposite sign.
    pub fn negated(&self) -> Money {
        Money { minor: -self.minor, currency: self.currency }
    }

    pub fn is_zero(&self) -> bool {
        self.minor == 0
    }

    /// Formats the amount as `1,234.50 USD`.
    pub fn format(&self, mark: Mark) -> String {
        let sign = if self.minor < 0 { "-" } else { "" };
        let abs = self.minor.unsigned_abs();
        let (whole, fraction) = (abs / 100, abs % 100);
        let digits = whole.to_string();
        let mut grouped = String::new();
        for (index, digit) in digits.chars().enumerate() {
            if index > 0 && (digits.len() - index) % 3 == 0 {
                grouped.push(mark.group());
            }
            grouped.push(digit);
        }
        format!("{sign}{grouped}{}{fraction:02} {}", mark.decimal(), self.currency)
    }

    /// Reads `12.50`, `-3`, `$12.50`, `12.50 USD` or `1,234.5 EUR`; a bare number or a `$` amount is in USD.
    pub fn parse(text: &str) -> Result<Money, ParseError> {
        let text = text.trim();
        if text.is_empty() {
            return Err(ParseError::Empty);
        }
        let (number, currency) = match text.rsplit_once(' ') {
            Some((number, code)) if code.chars().all(|c| c.is_ascii_alphabetic()) => (number.trim(), Currency::new(code)?),
            _ => (text, Currency::USD),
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
        let minor = whole * 100 + fraction;
        Ok(Money { minor: if negative { -minor } else { minor }, currency })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip() {
        let m = Money::parse("1,234.50 eur").unwrap();
        assert_eq!(m, Money::from_minor(123_450, Currency::new("EUR").unwrap()));
        assert_eq!(m.format(Mark::Dot), "1,234.50 EUR");
        assert_eq!(m.format(Mark::Comma), "1.234,50 EUR");
    }

    #[test]
    fn bare_numbers_are_dollars() {
        assert_eq!(Money::parse("$5").unwrap(), Money::from_minor(500, Currency::USD));
        assert_eq!(Money::parse("-0.5").unwrap().minor(), -50);
    }

    #[test]
    fn bad_input() {
        assert_eq!(Money::parse(""), Err(ParseError::Empty));
        assert!(matches!(Money::parse("12.345"), Err(ParseError::BadNumber(_))));
        assert!(matches!(Money::parse("5 EURO"), Err(ParseError::BadCurrency(_))));
    }

    #[test]
    fn mismatch() {
        let eur = Currency::new("eur").unwrap();
        assert!(Money::from_minor(1, Currency::USD).checked_add(&Money::from_minor(1, eur)).is_err());
        assert_eq!(Money::from_minor(5, eur).checked_add(&Money::from_minor(7, eur)).unwrap().minor(), 12);
    }
}
