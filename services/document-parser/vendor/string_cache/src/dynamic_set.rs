// Copyright 2014 The Servo Project Developers. See the COPYRIGHT
// file at the top-level directory of this distribution.
//
// Licensed under the Apache License, Version 2.0 <LICENSE-APACHE or
// http://www.apache.org/licenses/LICENSE-2.0> or the MIT license
// <LICENSE-MIT or http://opensource.org/licenses/MIT>, at your
// option. This file may not be copied, modified, or distributed
// except according to those terms.

use parking_lot::Mutex;
use std::borrow::Cow;
use std::cell::UnsafeCell;
use std::ptr::NonNull;
use std::sync::OnceLock;
use std::sync::atomic::AtomicIsize;
use std::sync::atomic::Ordering::SeqCst;

const NB_BUCKETS: usize = 1 << 12; // 4096
const BUCKET_MASK: u64 = (1 << 12) - 1;

static HASH_SEED: OnceLock<u64> = OnceLock::new();

/// Mixes a per-process secret into the hash that picks a bucket, so names cannot be crafted to
/// share one: the unkeyed hash (the key of the static set is public) puts any 4,096th name in the
/// same bucket, and a chain of 40,000 costs seconds. Returns `false` and changes nothing when the
/// seed was already fixed, by an earlier call or by the first dynamic atom made: entries made
/// under another seed would not be found again. `0` (the default) is the unmixed hash.
pub fn set_hash_seed(seed: u64) -> bool {
    HASH_SEED.set(seed).is_ok()
}

/// `hash` as the dynamic set stores it, under the seed in force (fixed to `0` by the first use).
fn seeded(hash: u64) -> u64 {
    mix(hash, *HASH_SEED.get_or_init(|| 0))
}

fn mix(hash: u64, seed: u64) -> u64 {
    if seed == 0 {
        return hash;
    }

    // splitmix64 finaliser over the seeded hash: the bucket bits depend on every input bit and on
    // the seed non-linearly.
    let mut x = hash ^ seed;
    x = (x ^ (x >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    x = (x ^ (x >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    x ^ (x >> 31)
}

/// The bucket a name with this unseeded hash lands in.
pub(crate) fn bucket_index(hash: u64) -> usize {
    (mix(hash, HASH_SEED.get().copied().unwrap_or(0)) & BUCKET_MASK) as usize
}

pub(crate) struct Set {
    buckets: Box<[Mutex<Option<NonNull<Entry>>>]>,
}

pub(crate) struct Entry {
    // These fields can be accessed freely by `Atom` methods
    pub(crate) string: Box<str>,
    pub(crate) hash: u64,
    pub(crate) ref_count: AtomicIsize,
    // This field is protected by a `Mutex` in `Set`
    next_in_bucket: UnsafeCell<Option<NonNull<Entry>>>,
}

// SAFETY: Access to the global linked list is strictly guarded by a Mutex,
// and the reference counts are atomic. Even though `NonNull` is strictly
// `!Send` and `!Sync`, the surrounding architecture makes it safe to share.
unsafe impl Send for Entry {}
unsafe impl Sync for Entry {}

unsafe impl Send for Set {}
unsafe impl Sync for Set {}

pub(crate) fn dynamic_set() -> &'static Set {
    // NOTE: Using const initialization for buckets breaks the small-stack test.
    static DYNAMIC_SET: OnceLock<Set> = OnceLock::new();

    DYNAMIC_SET.get_or_init(|| {
        let buckets = (0..NB_BUCKETS).map(|_| Mutex::new(None)).collect();
        Set { buckets }
    })
}

impl Set {
    pub(crate) fn insert(&self, string: Cow<str>, hash: u64) -> NonNull<Entry> {
        let hash = seeded(hash);
        let bucket_index = (hash & BUCKET_MASK) as usize;
        let mut linked_list = self.buckets[bucket_index].lock();

        {
            let mut ptr: Option<NonNull<Entry>> = *linked_list;

            while let Some(entry_ptr) = ptr {
                // SAFETY: We hold the Mutex lock for this bucket, so no other thread can mutate
                // the linked list. The `NonNull` pointer is guaranteed to point to a valid Entry.
                let entry = unsafe { entry_ptr.as_ref() };
                if entry.hash == hash && *entry.string == *string {
                    let old_size = entry.ref_count.fetch_add(1, SeqCst);
                    if old_size > 0 {
                        if old_size == isize::MAX {
                            std::process::abort();
                        }
                        return entry_ptr;
                    }
                    // Uh-oh. The pointer's reference count was zero, which means someone may try
                    // to free it. (Naive attempts to defend against this, for example having the
                    // destructor check to see whether the reference count is indeed zero, don't
                    // work due to ABA.) Thus we need to temporarily add a duplicate string to the
                    // list.
                    entry.ref_count.fetch_sub(1, SeqCst);
                    break;
                }
                // SAFETY: We hold the Mutex lock for this bucket, so no other thread can mutate
                // the linked list.
                ptr = unsafe { entry.next_in_bucket.get().read() };
            }
        }
        let string = string.into_owned();
        let entry = Box::new(Entry {
            next_in_bucket: UnsafeCell::new(linked_list.take()),
            hash,
            ref_count: AtomicIsize::new(1),
            string: string.into_boxed_str(),
        });
        let ptr = NonNull::from(Box::leak(entry));
        *linked_list = Some(ptr);
        ptr
    }

    pub(crate) fn remove(&self, ptr: *mut Entry) {
        // SAFETY: The caller provides a pointer derived from a valid Atom. We hold the lock
        // below, and `ptr` is guaranteed to be valid until we drop the `Box` later in this function.
        let value: &Entry = unsafe { &*ptr };
        let bucket_index = (value.hash & BUCKET_MASK) as usize;

        let mut lock_guard = self.buckets[bucket_index].lock();
        debug_assert!(value.ref_count.load(SeqCst) == 0);
        let mut current: &mut Option<NonNull<Entry>> = &mut lock_guard;

        while let Some(entry_ptr) = *current {
            if entry_ptr.as_ptr() == ptr {
                // SAFETY: The reference count has reached 0, and we hold the bucket lock.
                // We have exclusive access to recreate the Box and deallocate the memory.
                let unlinked_entry = unsafe { Box::from_raw(entry_ptr.as_ptr()) };
                *current = unlinked_entry.next_in_bucket.into_inner();
                // We’re done accessing data protected by the mutex
                drop(lock_guard);
                // The `Box` is deallocated here after releasing the lock
                break;
            }
            // SAFETY: We hold the bucket lock, so the pointer remains valid and unaliased here.
            // Still, don’t create `&mut Entry` here because `Atom` methods may have a `&Entry`.
            let entry = unsafe { entry_ptr.as_ref() };
            // SAFETY: The `UnsafeCell` is safe to access here because we hold the `Mutex`
            current = unsafe { &mut *entry.next_in_bucket.get() };
        }
    }
}

#[cfg(feature = "malloc_size_of")]
pub fn malloc_size_of_dynamic_set(ops: &mut malloc_size_of::MallocSizeOfOps) -> usize {
    let mut sum = 0;
    for bucket in &dynamic_set().buckets {
        let guard = bucket.lock();
        let mut next: Option<NonNull<Entry>> = *guard;
        while let Some(ptr) = next {
            // We would use `<Box<Entry> as malloc_size_of::MallocSizeOf>` here,
            // but we don’t have `&Box<Entry>` only `NonNull<Entry>`.
            // SAFETY: `ptr` is a valid heap-allocated pointer
            sum += unsafe { ops.malloc_size_of::<Entry>(ptr.as_ptr()) };

            // SAFETY: `ptr` is a valid pointer
            let entry = unsafe { ptr.as_ref() };
            sum += <Box<str> as malloc_size_of::MallocSizeOf>::size_of(&entry.string, ops);

            // SAFETY: `UnsafeCell` is safe to access since we’re holding the `Mutex`
            next = unsafe { *entry.next_in_bucket.get() };
        }
    }
    sum
}

#[cfg(test)]
mod tests {
    use crate::DefaultAtom;

    /// One test: the seed is process-wide and fixed by the first dynamic atom.
    #[test]
    fn a_seed_spreads_names_that_collide_without_one() {
        const WANT: usize = 300;

        // Names the unseeded set puts in bucket 0: one in 4,096 candidates.
        let mut names = Vec::new();
        let mut n = 0_u64;
        while names.len() < WANT {
            let name = format!("collide-name-{n}");
            if DefaultAtom::unseeded_hash(&name).is_some_and(|h| h & 0xFFF == 0) {
                names.push(name);
            }
            n += 1;
        }
        let spread = |names: &[String]| {
            let mut buckets = std::collections::HashSet::new();
            for name in names {
                buckets.insert(DefaultAtom::bucket_of(DefaultAtom::unseeded_hash(name).unwrap()));
            }
            buckets.len()
        };

        // Before any seed: every name in one bucket, as upstream.
        assert_eq!(spread(&names), 1);

        assert!(super::set_hash_seed(0x1234_5678_9ABC_DEF1));
        assert!(!super::set_hash_seed(7), "the seed is fixed once");

        // 300 names over 4,096 buckets: a handful at most share one.
        assert!(spread(&names) > 200, "{}", spread(&names));

        // Atoms made under the seed still dedupe, compare and are freed.
        let first: Vec<DefaultAtom> = names.iter().map(|n| DefaultAtom::from(n.as_str())).collect();
        let again: Vec<DefaultAtom> = names.iter().map(|n| DefaultAtom::from(n.as_str())).collect();
        assert!(first.iter().zip(&again).all(|(a, b)| a == b));
        assert_eq!(&*first[5], names[5].as_str());
        drop(first);
        drop(again);
        let fresh = DefaultAtom::from(names[5].as_str());
        assert_eq!(&*fresh, names[5].as_str());
    }
}
