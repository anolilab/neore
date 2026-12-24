//! Calendar dates without a time zone: parsing, comparison and month arithmetic.
use std::fmt;

use crate::errors::{Error, Result};

/// A day in the proleptic Gregorian calendar.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Date {
    pub year: i32,
    pub month: u32,
    pub day: u32,
}

pub fn is_leap(year: i32) -> bool {
    (year % 4 == 0 && year % 100 != 0) || year % 400 == 0
}

pub fn days_in_month(year: i32, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        _ => {
            if is_leap(year) {
                29
            } else {
                28
            }
        }
    }
}

impl Date {
    /// A date, or `None` when the day does not exist.
    pub fn new(year: i32, month: u32, day: u32) -> Option<Date> {
        if (1..=12).contains(&month) && day >= 1 && day <= days_in_month(year, month) {
            Some(Date { year, month, day })
        } else {
            None
        }
    }

    /// Reads `2026-01-31` or `2026/01/31`.
    pub fn parse(text: &str) -> Result<Date> {
        let text = text.trim();
        let parts: Vec<&str> = text.split(['-', '/']).collect();
        if let [year, month, day] = parts.as_slice() {
            if let (Ok(year), Ok(month), Ok(day)) = (year.parse::<i32>(), month.parse::<u32>(), day.parse::<u32>()) {
                if let Some(date) = Date::new(year, month, day) {
                    return Ok(date);
                }
            }
        }
        Err(Error::Usage(format!("not a date: {text}")))
    }

    /// Days since 1970-01-01 (negative before it).
    pub fn ordinal(&self) -> i64 {
        let mut days: i64 = 0;
        if self.year >= 1970 {
            for year in 1970..self.year {
                days += if is_leap(year) { 366 } else { 365 };
            }
        } else {
            for year in self.year..1970 {
                days -= if is_leap(year) { 366 } else { 365 };
            }
        }
        for month in 1..self.month {
            days += i64::from(days_in_month(self.year, month));
        }
        days + i64::from(self.day) - 1
    }

    /// The date `days` later (or earlier, when negative).
    pub fn plus_days(&self, days: i64) -> Date {
        let mut date = *self;
        let mut left = days;
        while left > 0 {
            let remaining = i64::from(days_in_month(date.year, date.month) - date.day);
            if left <= remaining {
                date.day += left as u32;
                return date;
            }
            left -= remaining + 1;
            date = date.first_of_next_month();
        }
        while left < 0 {
            if left.unsigned_abs() < u64::from(date.day) {
                date.day -= left.unsigned_abs() as u32;
                return date;
            }
            left += i64::from(date.day);
            date = date.last_of_previous_month();
        }
        date
    }

    fn first_of_next_month(&self) -> Date {
        if self.month == 12 {
            Date { year: self.year + 1, month: 1, day: 1 }
        } else {
            Date { year: self.year, month: self.month + 1, day: 1 }
        }
    }

    fn last_of_previous_month(&self) -> Date {
        let (year, month) = if self.month == 1 { (self.year - 1, 12) } else { (self.year, self.month - 1) };
        Date { year, month, day: days_in_month(year, month) }
    }

    /// The date `months` later (or earlier, when negative). When the target month is shorter, the day is clamped to its last day:
    /// January 31 plus one month is February 28, or February 29 in a leap year.
    pub fn plus_months(&self, months: i32) -> Date {
        let index = self.year * 12 + (self.month as i32 - 1) + months;
        let year = index.div_euclid(12);
        let month = index.rem_euclid(12) as u32 + 1;
        Date { year, month, day: self.day.min(days_in_month(year, month)) }
    }

    /// The last day of this date's month.
    pub fn month_end(&self) -> Date {
        Date { year: self.year, month: self.month, day: days_in_month(self.year, self.month) }
    }
}

impl fmt::Display for Date {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{:04}-{:02}-{:02}", self.year, self.month, self.day)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn d(text: &str) -> Date {
        Date::parse(text).unwrap()
    }

    #[test]
    fn parse_and_display() {
        assert_eq!(d("2026/1/5").to_string(), "2026-01-05");
        assert!(Date::parse("2026-02-30").is_err());
        assert!(Date::parse("soon").is_err());
    }

    #[test]
    fn leap_years() {
        assert!(is_leap(2024) && !is_leap(2100) && is_leap(2000));
        assert_eq!(days_in_month(2024, 2), 29);
        assert_eq!(days_in_month(2026, 2), 28);
    }

    #[test]
    fn days() {
        assert_eq!(d("2026-01-31").plus_days(1), d("2026-02-01"));
        assert_eq!(d("2026-03-01").plus_days(-1), d("2026-02-28"));
        assert_eq!(d("2026-12-31").plus_days(366), d("2028-01-01"));
        assert_eq!(d("1970-01-02").ordinal(), 1);
    }

    #[test]
    fn months_clamp() {
        assert_eq!(d("2026-01-31").plus_months(1), d("2026-02-28"));
        assert_eq!(d("2024-01-31").plus_months(1), d("2024-02-29"));
        assert_eq!(d("2026-03-31").plus_months(-1), d("2026-02-28"));
        assert_eq!(d("2026-11-15").plus_months(3), d("2027-02-15"));
    }
}
