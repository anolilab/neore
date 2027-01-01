//! What the calls of a session cost: the price of one call, and the running total ACP's `usage_update` reports.

use super::super::provider::{CachePrice, Usage};

/// Money is added as whole picodollars (a millionth of a millionth of a dollar: one token at a dollar per million is a
/// million of them), so a session of many small calls sums exactly. A `u64` holds 18 million dollars.
const PICO: f64 = 1e12;

/// What a session has cost so far.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct Tally {
    /// In picodollars.
    pub(super) spent: u64,
    /// False for a session loaded from a record in which a reply has no cost (an older build saved it): `spent` leaves that
    /// reply out, so it is not the session's cost and is not reported as one.
    pub(super) whole: bool,
}

impl Default for Tally {
    fn default() -> Tally {
        Tally {
            spent: 0,
            whole: true,
        }
    }
}

impl Tally {
    pub(super) fn add(&mut self, dollars: f64) {
        // A cast of a float saturates, and a value that is not a number is zero.
        self.spent = self.spent.saturating_add((dollars * PICO).round() as u64);
    }

    pub(super) fn dollars(self) -> f64 {
        self.spent as f64 / PICO
    }
}

/// What one call cost.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct Charge {
    pub(super) dollars: f64,
    /// Some cached tokens had no price of their own and are priced at the input rate.
    pub(super) approximate: bool,
}

/// The cost of a call: what the provider says it charged, else its tokens at `price` (dollars per token, input and output)
/// and `cache`; `None` when neither is known.
pub(super) fn charge(
    usage: &Usage,
    price: Option<(f64, f64)>,
    cache: CachePrice,
) -> Option<Charge> {
    if let Some(dollars) = usage.cost {
        return Some(Charge {
            dollars,
            approximate: false,
        });
    }

    let (input, output) = price?;
    // `Usage::input` counts the cached tokens too.
    let fresh = usage
        .input
        .saturating_sub(usage.cache_read.saturating_add(usage.cache_creation));

    Some(Charge {
        dollars: fresh as f64 * input
            + usage.cache_read as f64 * cache.read.unwrap_or(input)
            + usage.cache_creation as f64 * cache.write.unwrap_or(input)
            + usage.output as f64 * output,
        approximate: (usage.cache_read > 0 && cache.read.is_none())
            || (usage.cache_creation > 0 && cache.write.is_none()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const M: f64 = 1e-6;

    /// Four steps of one conversation at 2 and 10 dollars per million: each writes what is new to the cache and reads the rest.
    const STEPS: [Usage; 4] = [
        step(50, 0, 40_000, 700),
        step(40, 40_000, 4_400, 700),
        step(40, 44_400, 3_000, 700),
        step(40, 47_400, 3_000, 700),
    ];

    const fn step(fresh: u64, read: u64, write: u64, output: u64) -> Usage {
        Usage {
            input: fresh + read + write,
            output,
            cache_read: read,
            cache_creation: write,
            cost: None,
        }
    }

    fn total(cache: CachePrice) -> (f64, bool) {
        let mut tally = Tally::default();
        let mut approximate = false;

        for usage in &STEPS {
            let charge = charge(usage, Some((2.0 * M, 10.0 * M)), cache).unwrap();

            tally.add(charge.dollars);
            approximate |= charge.approximate;
        }

        (tally.dollars(), approximate)
    }

    #[test]
    fn a_cache_write_costs_its_own_price_and_the_input_rate_only_where_that_is_unknown() {
        let read = Some(0.2 * M);

        assert_eq!(
            total(CachePrice {
                read,
                write: Some(2.5 * M)
            }),
            (0.1807, false)
        );
        assert_eq!(total(CachePrice { read, write: None }), (0.1555, true));
    }

    #[test]
    fn what_is_approximate_is_only_a_cached_token_with_no_price() {
        let price = Some((2.0 * M, 10.0 * M));
        let write_only = CachePrice {
            read: None,
            write: Some(2.5 * M),
        };
        let marked = |usage: Usage, cache| charge(&usage, price, cache).unwrap().approximate;

        assert!(!marked(step(10, 0, 0, 1), CachePrice::default()));
        assert!(!marked(step(10, 0, 5, 1), write_only));
        assert!(marked(step(10, 5, 0, 1), write_only));
    }

    #[test]
    fn what_the_provider_charged_goes_before_any_price_and_needs_none() {
        let charged = Usage {
            cost: Some(0.0123),
            ..step(10, 5, 5, 1)
        };
        let known = Some(Charge {
            dollars: 0.0123,
            approximate: false,
        });

        assert_eq!(
            charge(&charged, Some((1.0, 1.0)), CachePrice::default()),
            known
        );
        assert_eq!(charge(&charged, None, CachePrice::default()), known);
        assert_eq!(
            charge(&step(10, 0, 0, 1), None, CachePrice::default()),
            None
        );
    }

    #[test]
    fn many_small_steps_do_not_drift() {
        let mut tally = Tally::default();

        // A tenth of a cent has no exact float, so a float sum of these is not 1000.
        for _ in 0..1_000_000 {
            tally.add(0.001);
        }

        assert_eq!(tally.dollars(), 1_000.0);

        tally.add(f64::MAX);
        assert_eq!(tally.spent, u64::MAX);
    }
}
