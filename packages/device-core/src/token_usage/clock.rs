//! The times of log lines, in milliseconds since 1970.

use serde::Deserialize;

pub(super) const SECOND: i64 = 1_000;
pub(super) const DAY: i64 = 86_400 * SECOND;

/// Reads the time of a line, and refuses one no agent can have written.
#[derive(Clone, Copy)]
pub(super) struct Clock {
    end: i64,
}

/// A time as a log has it: text, or a number of seconds or milliseconds.
#[derive(Deserialize)]
#[serde(untagged)]
pub(super) enum Stamp {
    Text(String),
    Number(i64),
}

impl Clock {
    /// 2023-01-01: neither agent existed.
    const START: i64 = 19_358 * DAY;

    /// Takes times up to a day after `now`, for a clock that runs ahead, and after the end of the `last` day asked for.
    pub(super) fn new(now: i64, last: i64) -> Clock {
        Clock {
            end: now.max(last).saturating_add(DAY),
        }
    }

    /// `stamp` in milliseconds since 1970, `None` for one that is not a time or cannot be right (another unit, the far future).
    pub(super) fn instant(self, stamp: Option<&Stamp>) -> Option<i64> {
        let possible = |at: &i64| (Clock::START..self.end).contains(at);

        match stamp? {
            Stamp::Text(text) => parse_time(text).filter(possible),
            Stamp::Number(number) => Some(*number)
                .filter(possible)
                .or_else(|| number.checked_mul(SECOND).filter(possible)),
        }
    }
}

/// `2026-12-30T23:30:00.125Z`, or with an offset (`+01:00`), in milliseconds since 1970.
fn parse_time(text: &str) -> Option<i64> {
    let bytes = text.trim().as_bytes();
    let number = |from: usize, digits: usize| {
        bytes
            .get(from..from + digits)?
            .iter()
            .try_fold(0, |sum, byte| {
                byte.is_ascii_digit()
                    .then(|| sum * 10 + i64::from(byte - b'0'))
            })
    };
    let mark = |at: usize, marks: &[u8]| bytes.get(at).is_some_and(|byte| marks.contains(byte));

    if !(mark(4, b"-") && mark(7, b"-") && mark(10, b"Tt ") && mark(13, b":") && mark(16, b":")) {
        return None;
    }

    let (year, month, day) = (number(0, 4)?, number(5, 2)?, number(8, 2)?);
    let (hour, minute, second) = (number(11, 2)?, number(14, 2)?, number(17, 2)?);

    if !((1..=12).contains(&month) && (1..=days_in(year, month)).contains(&day))
        || hour > 23
        || minute > 59
        || second > 60
    {
        return None;
    }

    let mut at = 19;
    let mut millis = 0;

    if mark(at, b".") {
        at += 1;

        let digits = bytes[at..]
            .iter()
            .take_while(|b| b.is_ascii_digit())
            .count();

        for place in 0..3 {
            millis = millis * 10
                + if place < digits {
                    number(at + place, 1)?
                } else {
                    0
                };
        }

        at += digits;
    }

    let offset = match bytes.get(at)? {
        b'Z' | b'z' if bytes.len() == at + 1 => 0,
        sign @ (b'+' | b'-') if bytes.len() == at + 6 && mark(at + 3, b":") => {
            let (hours, minutes) = (number(at + 1, 2)?, number(at + 4, 2)?);

            if hours > 23 || minutes > 59 {
                return None;
            }

            let minutes = hours * 60 + minutes;

            if *sign == b'+' {
                minutes
            } else {
                -minutes
            }
        }
        _ => return None,
    };

    // Days since 1970 of a date of the Gregorian calendar, counted in years that begin in March, so a leap day comes last.
    let (year, month) = if month > 2 {
        (year, month - 3)
    } else {
        (year - 1, month + 9)
    };
    let days =
        year * 365 + year / 4 - year / 100 + year / 400 + (month * 153 + 2) / 5 + day - 1 - 719_468;

    Some(days * DAY + ((hour * 60 + minute - offset) * 60 + second) * SECOND + millis)
}

fn days_in(year: i64, month: i64) -> i64 {
    match month {
        2 if year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 2026-03-02T00:00:00Z.
    const MONDAY: i64 = 1_772_409_600 * SECOND;

    #[test]
    fn a_time_is_read_with_its_offset_and_only_when_it_is_one() {
        assert_eq!(parse_time("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_time("2026-03-02T00:00:00Z"), Some(MONDAY));
        assert_eq!(
            parse_time("2024-02-29T23:59:59.5Z"),
            Some(1_709_251_199_500)
        );
        assert_eq!(
            parse_time("2026-03-02T01:30:00.123456+01:30"),
            Some(MONDAY + 123)
        );

        for wrong in [
            "",
            "2026-03-02",
            "2026-03-02T00:00:00",
            "2026-13-02T00:00:00Z",
            "2026-03-02T24:00:00Z",
            "2026-03-02T00:00:00+0100",
            "+2026-03-02T00:00:00Z",
            "2026-03-02T00:00:00.Zé",
        ] {
            assert_eq!(parse_time(wrong), None, "{wrong}");
        }
    }

    #[test]
    fn a_day_the_month_does_not_have_and_an_offset_that_is_none_are_no_time() {
        for right in [
            "2024-02-29T00:00:00Z",
            "2000-02-29T00:00:00Z",
            "2026-04-30T00:00:00Z",
            "2026-12-31T00:00:00-23:59",
        ] {
            assert!(parse_time(right).is_some(), "{right}");
        }

        for wrong in [
            "2026-02-30T00:00:00Z",
            "2026-02-29T00:00:00Z",
            "2100-02-29T00:00:00Z",
            "2026-04-31T00:00:00Z",
            "2026-03-00T00:00:00Z",
            "2026-03-02T00:00:00+00:99",
            "2026-03-02T00:00:00-24:00",
        ] {
            assert_eq!(parse_time(wrong), None, "{wrong}");
        }
    }

    #[test]
    fn a_number_is_seconds_or_milliseconds_and_nothing_else() {
        let instant = |number| Clock::new(MONDAY, MONDAY).instant(Some(&Stamp::Number(number)));

        assert_eq!(instant(MONDAY), Some(MONDAY));
        assert_eq!(instant(MONDAY / SECOND), Some(MONDAY));
        assert_eq!(instant(MONDAY * 1_000), None);
        assert_eq!(instant(i64::MAX), None);
    }

    #[test]
    fn a_time_may_be_a_day_after_now_or_after_the_last_day_asked_for() {
        let takes = |clock: Clock, at| clock.instant(Some(&Stamp::Number(at))).is_some();

        for clock in [Clock::new(MONDAY, 0), Clock::new(0, MONDAY)] {
            assert!(takes(clock, MONDAY + DAY - 1));
            assert!(!takes(clock, MONDAY + DAY));
        }
    }
}
