// Copyright 2014 The Servo Project Developers. See the COPYRIGHT
// file at the top-level directory of this distribution.
//
// Licensed under the Apache License, Version 2.0 <LICENSE-APACHE or
// http://www.apache.org/licenses/LICENSE-2.0> or the MIT license
// <LICENSE-MIT or http://opensource.org/licenses/MIT>, at your
// option. This file may not be copied, modified, or distributed
// except according to those terms.

//! The table of dynamic (long, non-static) atoms.
//!
//! Upstream keeps 4,096 linked-list buckets under a public hash: N distinct names make chains of
//! N/4096 that every insert walks, so it is quadratic in the names, and names crafted into one
//! bucket make it worse (see `PATCHES.md`). Here the table is a growable hash set keyed by the
//! string under a hasher seeded per process, so an insert is constant time on average whatever
//! the names are. The entry's own `hash` (the static set's hash, what `Atom::get_hash` and
//! `precomputed_hash` expose) is unchanged.

use std::borrow::{Borrow, Cow};
use std::collections::HashSet;
use std::hash::{BuildHasher, Hash, Hasher};
use std::ptr::NonNull;
use std::sync::atomic::AtomicIsize;
use std::sync::atomic::Ordering::SeqCst;
use std::sync::{Mutex, OnceLock};

static HASH_SEED: OnceLock<[u64; 2]> = OnceLock::new();

/// Sets the per-process secret the table hashes names under. Returns `false` and changes nothing
/// if a seed is already fixed, by an earlier call or by the first dynamic atom made: the table is
/// built under one seed for the life of the process.
pub fn set_hash_seed(seed: u64) -> bool {
    HASH_SEED.set(expand(seed)).is_ok()
}

/// splitmix64, twice: one 64-bit seed into the two words the hasher takes.
fn expand(seed: u64) -> [u64; 2] {
    let mut x = seed;
    let mut next = || {
        x = x.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = x;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    };

    [next(), next()]
}

/// The seed used when none was set: std's random state where the platform has one, mixed with
/// addresses (which differ per process under ASLR). A caller on a platform without a randomness
/// source (wasm32) should set a seed itself.
fn fallback_seed() -> [u64; 2] {
    let local = 0_u8;
    let mut hasher = std::collections::hash_map::RandomState::new().build_hasher();
    hasher.write_usize(&local as *const u8 as usize);
    hasher.write_usize(fallback_seed as fn() -> [u64; 2] as usize);

    expand(hasher.finish())
}

/// SipHash (std's, unkeyed) over the two seed words and then the string: the output depends on
/// the seed in a way a caller who does not have it cannot predict.
#[derive(Clone)]
struct SeededState([u64; 2]);

impl BuildHasher for SeededState {
    type Hasher = std::hash::DefaultHasher;

    fn build_hasher(&self) -> Self::Hasher {
        let mut hasher = std::hash::DefaultHasher::new();
        hasher.write_u64(self.0[0]);
        hasher.write_u64(self.0[1]);
        hasher
    }
}

pub(crate) struct Entry {
    // These fields can be accessed freely by `Atom` methods
    pub(crate) string: Box<str>,
    pub(crate) hash: u64,
    pub(crate) ref_count: AtomicIsize,
}

/// An `Entry` in the set, looked up by its string.
struct Key(NonNull<Entry>);

impl Key {
    fn string(&self) -> &str {
        // SAFETY: an entry stays allocated while it is in the set (`remove` takes it out first).
        unsafe { &self.0.as_ref().string }
    }
}

impl Borrow<str> for Key {
    fn borrow(&self) -> &str {
        self.string()
    }
}

impl Hash for Key {
    // Must hash like `str`, for `Borrow<str>` lookups.
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.string().hash(state);
    }
}

impl PartialEq for Key {
    fn eq(&self, other: &Self) -> bool {
        self.string() == other.string()
    }
}

impl Eq for Key {}

// SAFETY: access to the set is strictly guarded by a Mutex, and the reference counts are atomic.
// Even though `NonNull` is strictly `!Send` and `!Sync`, the surrounding architecture makes it
// safe to share.
unsafe impl Send for Entry {}
unsafe impl Sync for Entry {}
unsafe impl Send for Key {}

pub(crate) struct Set {
    entries: Mutex<HashSet<Key, SeededState>>,
}

pub(crate) fn dynamic_set() -> &'static Set {
    // NOTE: Using const initialization breaks the small-stack test.
    static DYNAMIC_SET: OnceLock<Set> = OnceLock::new();

    DYNAMIC_SET.get_or_init(|| {
        let seed = *HASH_SEED.get_or_init(fallback_seed);

        Set {
            entries: Mutex::new(HashSet::with_hasher(SeededState(seed))),
        }
    })
}

impl Set {
    pub(crate) fn insert(&self, string: Cow<str>, hash: u64) -> NonNull<Entry> {
        let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());

        if let Some(found) = entries.get(&*string) {
            // SAFETY: the entry is in the set, so it is allocated.
            let entry = unsafe { found.0.as_ref() };
            let old_size = entry.ref_count.fetch_add(1, SeqCst);
            if old_size > 0 {
                if old_size == isize::MAX {
                    std::process::abort();
                }
                return found.0;
            }
            // The count was zero: another thread is about to free this entry (it is waiting on
            // the lock in `remove`). Undo and put a fresh entry in its place; `remove` sees that
            // the set no longer holds its pointer and only frees it.
            entry.ref_count.fetch_sub(1, SeqCst);
        }

        let entry = Box::new(Entry {
            hash,
            ref_count: AtomicIsize::new(1),
            string: string.into_owned().into_boxed_str(),
        });
        let ptr = NonNull::from(Box::leak(entry));
        entries.replace(Key(ptr));
        ptr
    }

    pub(crate) fn remove(&self, ptr: *mut Entry) {
        let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        // SAFETY: the caller provides a pointer derived from a valid Atom, valid until freed below.
        let value: &Entry = unsafe { &*ptr };
        debug_assert!(value.ref_count.load(SeqCst) == 0);

        if entries
            .get(&*value.string)
            .is_some_and(|found| found.0.as_ptr() == ptr)
        {
            entries.take(&*value.string);
        }
        drop(entries);
        // SAFETY: the count is zero and the entry is out of the set: nobody else can reach it.
        drop(unsafe { Box::from_raw(ptr) });
    }
}

#[cfg(test)]
mod tests {
    use crate::DefaultAtom;
    use std::collections::HashSet;
    use std::hash::{BuildHasher, Hasher};
    use std::time::{Duration, Instant};

    /// The cost of the table against a plain `HashSet<Box<str>>` over the same strings,
    /// interleaved, best of three. The set is within 6x on a quiet computer and was 16x on a busy
    /// one; upstream's 4,096 fixed buckets are over 50x at this size (chains of 200 that each
    /// insert walks). Timings only mean something
    /// optimised: `cargo test --release` (what `test:rust` runs).
    #[test]
    #[cfg_attr(debug_assertions, ignore = "timings need --release")]
    fn interning_costs_little_more_than_a_hash_set() {
        const NAMES: usize = 800_000;

        let strings: Vec<String> = (0..NAMES).map(|n| format!("data-name-{n:07}")).collect();
        let (mut atoms_best, mut set_best) = (Duration::MAX, Duration::MAX);

        for _ in 0..3 {
            let started = Instant::now();
            let atoms: Vec<DefaultAtom> = strings
                .iter()
                .map(|s| DefaultAtom::from(s.as_str()))
                .collect();
            drop(atoms);
            atoms_best = atoms_best.min(started.elapsed());

            let started = Instant::now();
            let set: HashSet<Box<str>> = strings.iter().map(|s| Box::from(s.as_str())).collect();
            drop(set);
            set_best = set_best.min(started.elapsed());
        }

        eprintln!("intern {atoms_best:?}, HashSet {set_best:?}");
        assert!(
            atoms_best < set_best * 25,
            "interning took {atoms_best:?}, a HashSet {set_best:?}"
        );
    }

    /// The table's hasher is keyed: two seeds give different hashes and different iteration
    /// orders, and the seed expands to non-trivial words. A table built unkeyed (the seed
    /// dropped) fails this.
    #[test]
    fn the_hasher_is_keyed_by_the_seed() {
        let (a, b) = (
            super::SeededState(super::expand(1)),
            super::SeededState(super::expand(2)),
        );
        assert_ne!(super::expand(1), super::expand(2));
        assert!(super::expand(0).iter().all(|&word| word != 0));

        let hash_of = |state: &super::SeededState| {
            let mut hasher = state.build_hasher();
            hasher.write(b"data-name-1");
            hasher.finish()
        };
        assert_ne!(hash_of(&a), hash_of(&b));

        let ordered = |state: super::SeededState| -> Vec<String> {
            let mut set = HashSet::with_hasher(state);
            set.extend((0..200).map(|n| format!("data-name-{n}")));
            set.into_iter().collect()
        };
        assert_ne!(ordered(a.clone()), ordered(b));
        assert_eq!(ordered(a.clone()), ordered(a));

        // And the live table is built under the seed in force, not an unkeyed hasher.
        let _ = DefaultAtom::from("some-long-dynamic-name");
        let entries = super::dynamic_set().entries.lock().unwrap();
        assert_eq!(Some(&entries.hasher().0), super::HASH_SEED.get());
    }

    #[test]
    fn many_distinct_names_stay_linear() {
        // 20,000 names under the unseeded-bucket scheme cost seconds when they collide; here
        // 400,000 distinct names take a fraction of a second in a debug build too.
        let started = std::time::Instant::now();
        let atoms: Vec<DefaultAtom> = (0..400_000)
            .map(|n| DefaultAtom::from(format!("data-name-{n}").as_str()))
            .collect();
        let again: Vec<DefaultAtom> = (0..400_000)
            .map(|n| DefaultAtom::from(format!("data-name-{n}").as_str()))
            .collect();

        assert!(atoms.iter().zip(&again).all(|(a, b)| a == b));
        assert!(started.elapsed() < std::time::Duration::from_secs(20));
    }

    #[test]
    fn atoms_dedupe_compare_hash_and_free() {
        let a = DefaultAtom::from("a-long-dynamic-name");
        let b = DefaultAtom::from(String::from("a-long-dynamic-name"));

        assert_eq!(a, b);
        assert_eq!(&*a, "a-long-dynamic-name");
        assert!(a.is_dynamic());
        // The same string has the same hash for the life of the process, and inline and static
        // atoms are untouched.
        assert_eq!(
            precomputed_hash::PrecomputedHash::precomputed_hash(&a),
            precomputed_hash::PrecomputedHash::precomputed_hash(&b)
        );
        assert!(DefaultAtom::from("short").is_inline());

        let hash = a.get_hash();
        drop(a);
        drop(b);
        // Freed with the last atom, and made again under the same hash.
        let c = DefaultAtom::from("a-long-dynamic-name");
        assert_eq!(c.get_hash(), hash);
    }

    #[test]
    fn the_seed_is_fixed_once() {
        // Another test may already have made a dynamic atom, which fixes it.
        let _ = DefaultAtom::from("some-long-dynamic-name");
        assert!(!super::set_hash_seed(7));

        let state = super::SeededState([1, 2]);
        let hash = |s: &super::SeededState| {
            let mut h = s.build_hasher();
            h.write(b"name");
            h.finish()
        };
        assert_ne!(hash(&state), hash(&super::SeededState([3, 4])));
    }
}
