//! How long a provider asks to wait before the next try, and what the agent does with it.
//!
//! A provider that answers 429 or 503 often says when to come back: the standard `retry-after` (a number of seconds, or an
//! HTTP date), `retry-after-ms`, the reset headers of the Anthropic protocol (`anthropic-ratelimit-*-reset`, RFC 3339 times) and
//! of the chat-completions protocol (`x-ratelimit-reset-requests` and `-tokens`, durations such as `6m0s` or `20ms`). Everything
//! here is a pure function of the header text and a clock that is passed in, so a test sleeps for nothing.
//!
//! The rules:
//!
//! - Only a 429 or a 503 is read this way (`provider.rs#classify`); every other status keeps its old meaning.
//! - `retry-after-ms`, then `retry-after`, decide when either is there and readable. Only without them the reset headers do, and
//!   of those the earliest: a reset header names when a bucket is full again, and the one that was spent is not named.
//! - The wait is never shorter than the ladder's own pause for that try (`pause`), so a server that says `0` is still given the
//!   ladder's time.
//! - A wait longer than [`MAX_WAIT`] is not slept: the turn ends with the reason `rate_limited` and a message that says how long
//!   the provider asked for, so the person decides. Only `retry-after` and `retry-after-ms` can ask for that: a reset header
//!   names when a bucket is full again, not when a try will be let through, so what it asks is never more than [`MAX_WAIT`].

use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// The longest a turn waits because a provider asked it to. Two minutes is longer than any pause of the ladder (`MAX_PAUSE`,
/// 30 s), and short enough that a person watching is not left with a silent screen.
pub const MAX_WAIT: Duration = Duration::from_secs(120);

/// The longest a header's value is read as: a day. A larger number is over the ceiling anyway, and it keeps the arithmetic
/// below far from any overflow.
const READ_UP_TO: Duration = Duration::from_secs(24 * 60 * 60);

/// What a header list says about when to come back, judged at `now`. `None` when it says nothing readable.
pub fn hint<'a>(
    headers: impl IntoIterator<Item = (&'a str, &'a str)>,
    now: SystemTime,
) -> Option<Duration> {
    let (mut millis, mut retry_after, mut resets): (
        Option<Duration>,
        Option<Duration>,
        Vec<Duration>,
    ) = (None, None, Vec::new());

    for (name, value) in headers {
        let name = name.to_ascii_lowercase();
        let value = value.trim();

        match name.as_str() {
            "retry-after-ms" => {
                millis = millis.or_else(|| whole_number(value).map(Duration::from_millis))
            }
            "retry-after" => retry_after = retry_after.or_else(|| after(value, now)),
            "anthropic-ratelimit-requests-reset"
            | "anthropic-ratelimit-tokens-reset"
            | "anthropic-ratelimit-input-tokens-reset"
            | "anthropic-ratelimit-output-tokens-reset" => {
                resets.extend(rfc3339(value).map(|at| until(at, now)));
            }
            "x-ratelimit-reset-requests" | "x-ratelimit-reset-tokens" => {
                resets.extend(go_duration(value));
            }
            _ => {}
        }
    }

    millis
        .or(retry_after)
        .or_else(|| resets.into_iter().min().map(|wait| wait.min(MAX_WAIT)))
        .map(|wait| wait.min(READ_UP_TO))
}

/// The pause before a try: the ladder's (`ladder`), or what the provider asked for when that is longer. A wait over [`MAX_WAIT`]
/// is never passed here: the caller reports it instead of sleeping.
pub fn pause(ladder: Duration, asked: Option<Duration>) -> Duration {
    asked.map_or(ladder, |wait| wait.max(ladder))
}

/// A wait in words for a person: `45 s`, `7 min`, `2 h`.
pub fn spoken(wait: Duration) -> String {
    let seconds = wait.as_secs().max(1);

    match seconds {
        0..=119 => format!("{seconds} s"),
        120..=3599 => format!("{} min", seconds.div_ceil(60)),
        _ => format!("{} h", seconds.div_ceil(3600)),
    }
}

fn whole_number(text: &str) -> Option<u64> {
    (!text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit()))
        .then(|| text.parse().ok())
        .flatten()
}

/// `retry-after`: seconds (whole, or with a fraction), or an HTTP date.
fn after(value: &str, now: SystemTime) -> Option<Duration> {
    if let Some(seconds) = decimal_seconds(value) {
        return Some(seconds);
    }

    http_date(value).map(|at| until(at, now))
}

fn decimal_seconds(text: &str) -> Option<Duration> {
    let (whole, fraction) = text.split_once('.').unwrap_or((text, ""));

    if whole.is_empty()
        || !whole.bytes().all(|byte| byte.is_ascii_digit())
        || !fraction.bytes().all(|byte| byte.is_ascii_digit())
        || (text.contains('.') && fraction.is_empty())
    {
        return None;
    }

    let seconds: f64 = text.parse().ok()?;

    (seconds.is_finite() && seconds >= 0.0)
        .then(|| Duration::from_secs_f64(seconds.min(READ_UP_TO.as_secs_f64())))
}

/// How long from `now` until `at` (nothing when it has passed).
fn until(at: u64, now: SystemTime) -> Duration {
    let now = now
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_secs());

    Duration::from_secs(at.saturating_sub(now))
}

/// Days from 1970-01-01 to the given civil date (proleptic Gregorian), for years 1970 and after.
fn days_from_civil(year: i64, month: i64, day: i64) -> Option<i64> {
    if !(1970..=9999).contains(&year) || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }

    let year = if month <= 2 { year - 1 } else { year };
    let era = year.div_euclid(400);
    let of_year = year.rem_euclid(400);
    let shifted_month = (month + 9) % 12;
    let of_month = (153 * shifted_month + 2) / 5 + day - 1;
    let of_era = of_year * 365 + of_year / 4 - of_year / 100 + of_month;

    Some(era * 146_097 + of_era - 719_468)
}

fn clock(hour: i64, minute: i64, second: i64) -> Option<i64> {
    ((0..24).contains(&hour) && (0..60).contains(&minute) && (0..=60).contains(&second))
        .then_some(hour * 3600 + minute * 60 + second)
}

/// An HTTP date in the form servers send (`Sun, 06 Nov 1994 08:49:37 GMT`), as seconds since the epoch.
fn http_date(text: &str) -> Option<u64> {
    let mut parts = text.split_whitespace();
    let day_name = parts.next()?;
    let (day, month, year, time, zone) = (
        parts.next()?,
        parts.next()?,
        parts.next()?,
        parts.next()?,
        parts.next()?,
    );

    if parts.next().is_some() || !day_name.ends_with(',') || zone != "GMT" {
        return None;
    }

    let month = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ]
    .iter()
    .position(|name| *name == month)? as i64
        + 1;
    let mut time = time.split(':');
    let (hour, minute, second) = (time.next()?, time.next()?, time.next()?);

    if time.next().is_some() {
        return None;
    }

    let days = days_from_civil(year.parse().ok()?, month, day.parse().ok()?)?;
    let seconds = clock(
        hour.parse().ok()?,
        minute.parse().ok()?,
        second.parse().ok()?,
    )?;

    u64::try_from(days * 86_400 + seconds).ok()
}

/// An RFC 3339 time with an offset (`2024-05-01T12:00:00Z`, `…:00.5+02:00`), as seconds since the epoch, the fraction dropped.
fn rfc3339(text: &str) -> Option<u64> {
    let (date, rest) = text.split_once(['T', 't'])?;
    let mut day = date.split('-');
    let (year, month, of_month) = (day.next()?, day.next()?, day.next()?);

    if day.next().is_some() {
        return None;
    }

    let (time, offset) = match rest.find(['Z', 'z', '+', '-']) {
        Some(at) => (&rest[..at], &rest[at..]),
        None => return None,
    };
    let time = time.split('.').next()?;
    let mut time = time.split(':');
    let (hour, minute, second) = (time.next()?, time.next()?, time.next()?);

    if time.next().is_some() {
        return None;
    }

    let offset_seconds = match offset {
        "Z" | "z" => 0,
        signed => {
            let sign = if signed.starts_with('-') { -1 } else { 1 };
            let (hours, minutes) = signed[1..].split_once(':')?;
            let (hours, minutes) = (hours.parse::<i64>().ok()?, minutes.parse::<i64>().ok()?);

            if !(0..24).contains(&hours) || !(0..60).contains(&minutes) {
                return None;
            }

            sign * (hours * 3600 + minutes * 60)
        }
    };
    let days = days_from_civil(
        year.parse().ok()?,
        month.parse().ok()?,
        of_month.parse().ok()?,
    )?;
    let seconds = clock(
        hour.parse().ok()?,
        minute.parse().ok()?,
        second.parse().ok()?,
    )?;

    u64::try_from(days * 86_400 + seconds - offset_seconds).ok()
}

/// A duration as the chat-completions rate-limit headers write it: `1s`, `6m0s`, `20ms`, `1h2m3.5s`.
fn go_duration(text: &str) -> Option<Duration> {
    let mut total = 0.0_f64;
    let mut rest = text;

    if rest.is_empty() {
        return None;
    }

    while !rest.is_empty() {
        let digits = rest
            .find(|c: char| !(c.is_ascii_digit() || c == '.'))
            .unwrap_or(rest.len());
        let number: f64 = rest[..digits].parse().ok()?;

        rest = &rest[digits..];

        let (scale, used) = if rest.starts_with("ms") {
            (0.001, 2)
        } else if rest.starts_with('h') {
            (3600.0, 1)
        } else if rest.starts_with('m') {
            (60.0, 1)
        } else if rest.starts_with('s') {
            (1.0, 1)
        } else {
            return None;
        };

        total += number * scale;
        rest = &rest[used..];
    }

    (total.is_finite() && total >= 0.0)
        .then(|| Duration::from_secs_f64(total.min(READ_UP_TO.as_secs_f64())))
}

#[cfg(test)]
mod tests {
    use super::*;

    const fn s(seconds: u64) -> Duration {
        Duration::from_secs(seconds)
    }

    fn at(epoch: u64) -> SystemTime {
        UNIX_EPOCH + s(epoch)
    }

    fn hinted(headers: &[(&str, &str)], now: u64) -> Option<Duration> {
        hint(headers.iter().copied(), at(now))
    }

    #[test]
    fn seconds_and_fractions_of_seconds_are_read() {
        assert_eq!(hinted(&[("retry-after", "30")], 0), Some(s(30)));
        assert_eq!(hinted(&[("Retry-After", " 7 ")], 0), Some(s(7)));
        assert_eq!(hinted(&[("retry-after", "0")], 0), Some(s(0)));
        assert_eq!(
            hinted(&[("retry-after", "1.5")], 0),
            Some(Duration::from_millis(1500))
        );
        assert_eq!(
            hinted(&[("retry-after-ms", "250")], 0),
            Some(Duration::from_millis(250))
        );
    }

    #[test]
    fn a_number_that_is_not_plain_is_no_hint() {
        for text in [
            "", "-5", "+5", "1e3", "abc", "1.", ".5", "1.2.3", "NaN", "inf", "5 s",
        ] {
            assert_eq!(hinted(&[("retry-after", text)], 0), None, "{text:?}");
        }

        assert_eq!(hinted(&[("retry-after-ms", "1.5")], 0), None);
        assert_eq!(hinted(&[("x-other", "30")], 0), None);
        assert_eq!(hinted(&[], 0), None);
    }

    #[test]
    fn an_http_date_is_the_time_from_now_until_then() {
        let date = "Sun, 06 Nov 1994 08:49:37 GMT";

        assert_eq!(
            hinted(&[("retry-after", date)], 784_111_777 - 45),
            Some(s(45))
        );
        // A date that has passed means now.
        assert_eq!(
            hinted(&[("retry-after", date)], 784_111_777 + 99),
            Some(s(0))
        );
        assert_eq!(hinted(&[("retry-after", date)], 784_111_777), Some(s(0)));
    }

    #[test]
    fn a_date_that_is_not_an_http_date_is_no_hint() {
        for text in [
            "Sun, 06 Nov 1994 08:49:37 UTC",
            "06 Nov 1994 08:49:37 GMT",
            "Sun, 06 Nov 1994 25:49:37 GMT",
            "Sun, 06 Foo 1994 08:49:37 GMT",
            "Sun, 32 Nov 1994 08:49:37 GMT",
            "Sun, 06 Nov 1969 08:49:37 GMT",
            "Sun, 06 Nov 1994 08:49 GMT",
            "Sun, 06 Nov 1994 08:49:37 GMT extra",
        ] {
            assert_eq!(hinted(&[("retry-after", text)], 0), None, "{text:?}");
        }
    }

    #[test]
    fn the_milliseconds_header_goes_before_the_seconds_one_and_both_before_the_resets() {
        let all = [
            ("retry-after", "30"),
            ("retry-after-ms", "1200"),
            ("x-ratelimit-reset-requests", "5s"),
        ];

        assert_eq!(hinted(&all, 0), Some(Duration::from_millis(1200)));
        assert_eq!(hinted(&all[..1], 0), Some(s(30)));
        // A header that cannot be read does not hide the next one.
        assert_eq!(
            hinted(&[("retry-after-ms", "soon"), ("retry-after", "9")], 0),
            Some(s(9))
        );
        assert_eq!(
            hinted(
                &[
                    ("retry-after", "later"),
                    ("x-ratelimit-reset-requests", "5s")
                ],
                0
            ),
            Some(s(5))
        );
    }

    #[test]
    fn the_reset_headers_of_the_first_protocol_are_times() {
        let now = 1_714_564_800;

        assert_eq!(
            hinted(
                &[("anthropic-ratelimit-requests-reset", "2024-05-01T12:00:30Z")],
                now
            ),
            Some(s(30))
        );
        // Several: the earliest, and a time with an offset and a fraction is read too.
        assert_eq!(
            hinted(
                &[
                    ("anthropic-ratelimit-tokens-reset", "2024-05-01T12:05:00Z"),
                    (
                        "anthropic-ratelimit-input-tokens-reset",
                        "2024-05-01T14:00:10.250+02:00"
                    ),
                    (
                        "anthropic-ratelimit-output-tokens-reset",
                        "2024-05-01T12:01:00Z"
                    ),
                ],
                now
            ),
            Some(s(10))
        );
        assert_eq!(
            hinted(
                &[("anthropic-ratelimit-requests-reset", "2024-05-01T11:00:00Z")],
                now
            ),
            Some(s(0))
        );
        assert_eq!(
            hinted(
                &[("anthropic-ratelimit-requests-reset", "2024-05-01 12:00:30")],
                now
            ),
            None
        );
        assert_eq!(
            hinted(
                &[("anthropic-ratelimit-requests-reset", "2024-13-01T12:00:30Z")],
                now
            ),
            None
        );
    }

    #[test]
    fn the_reset_headers_of_the_second_protocol_are_durations() {
        let read = go_duration;

        assert_eq!(read("1s"), Some(s(1)));
        assert_eq!(read("6m0s"), Some(s(360)));
        assert_eq!(read("20ms"), Some(Duration::from_millis(20)));
        assert_eq!(read("1h2m3.5s"), Some(Duration::from_millis(3_723_500)));
        assert_eq!(read("2m"), Some(s(120)));

        for text in ["", "s", "5", "5x", "-5s", "1s2", "m5"] {
            assert_eq!(read(text), None, "{text:?}");
        }

        assert_eq!(
            hinted(
                &[
                    ("x-ratelimit-reset-requests", "1m0s"),
                    ("x-ratelimit-reset-tokens", "2s"),
                ],
                0
            ),
            Some(s(2))
        );
    }

    #[test]
    fn a_huge_value_is_read_as_a_day_and_never_overflows() {
        let day = Some(s(24 * 60 * 60));

        assert_eq!(hinted(&[("retry-after", "99999999999999999999")], 0), day);
        assert_eq!(hinted(&[("retry-after", "9999999999")], 0), day);
        assert_eq!(
            hinted(&[("retry-after-ms", "18446744073709551615")], 0),
            day
        );
        assert_eq!(go_duration("99999999h"), day);
        assert_eq!(
            hinted(&[("retry-after", "Fri, 31 Dec 9999 23:59:59 GMT")], 0),
            day
        );
    }

    #[test]
    fn the_pause_is_the_longer_of_the_ladder_and_the_ask() {
        assert_eq!(pause(s(4), None), s(4));
        assert_eq!(pause(s(4), Some(s(0))), s(4));
        assert_eq!(pause(s(4), Some(s(10))), s(10));
        assert_eq!(pause(s(16), Some(s(10))), s(16));
        assert_eq!(pause(s(4), Some(MAX_WAIT)), MAX_WAIT);
    }

    #[test]
    fn a_reset_header_never_asks_for_more_than_the_agent_waits() {
        assert_eq!(
            hinted(&[("x-ratelimit-reset-tokens", "6m0s")], 0),
            Some(MAX_WAIT)
        );
        assert_eq!(
            hinted(
                &[("anthropic-ratelimit-tokens-reset", "2024-05-01T15:00:00Z")],
                1_714_564_800
            ),
            Some(MAX_WAIT)
        );
        // `retry-after` alone can ask for more.
        assert_eq!(hinted(&[("retry-after", "3600")], 0), Some(s(3600)));
    }

    #[test]
    fn an_offset_that_is_not_a_time_zone_is_no_time() {
        for text in [
            "2024-05-01T12:00:00+99999999999999:00",
            "2024-05-01T12:00:00+24:00",
            "2024-05-01T12:00:00-00:60",
            "2024-05-01T12:00:00+09999999999999999999:00",
        ] {
            assert_eq!(rfc3339(text), None, "{text}");
        }
    }

    #[test]
    fn a_wait_is_said_in_the_unit_a_person_reads() {
        assert_eq!(spoken(Duration::from_millis(200)), "1 s");
        assert_eq!(spoken(s(45)), "45 s");
        assert_eq!(spoken(s(119)), "119 s");
        assert_eq!(spoken(s(120)), "2 min");
        assert_eq!(spoken(s(301)), "6 min");
        assert_eq!(spoken(s(3599)), "60 min");
        assert_eq!(spoken(s(3600)), "1 h");
        assert_eq!(spoken(s(7200)), "2 h");
        assert_eq!(spoken(s(86_400)), "24 h");
    }

    #[test]
    fn the_calendar_is_right_on_the_dates_that_trip_a_calculation() {
        assert_eq!(
            http_date("Thu, 29 Feb 2024 23:59:59 GMT"),
            Some(1_709_251_199)
        );
        assert_eq!(
            http_date("Wed, 01 Mar 2000 00:00:00 GMT"),
            Some(951_868_800)
        );
        assert_eq!(rfc3339("2000-03-01T00:00:00Z"), Some(951_868_800));
        assert_eq!(rfc3339("2000-03-01t02:00:00+02:00"), Some(951_868_800));
        assert_eq!(rfc3339("2000-02-29T22:00:00-02:00"), Some(951_868_800));
    }
}
