# Patches to string_cache 0.11.0

Copied from crates.io `string_cache 0.11.0` (MIT OR Apache-2.0, licences alongside). Dropped:
`tests/`, `examples/`, `Cargo.lock` and `Cargo.toml.orig`; `Cargo.toml` lost its `[[example]]` and
`[[test]]` tables. Kept: `src/`, `Cargo.toml`, `README.md` and both licences.
Wired in by `[patch.crates-io]` in `../../Cargo.toml`. Code changes are in `src/dynamic_set.rs`
(plus two small test hooks in `src/atom.rs` and one re-export in `src/lib.rs`); the test is at the
end of `src/dynamic_set.rs` (`cargo test --manifest-path vendor/string_cache/Cargo.toml --lib`,
which `test:rust` runs).

Why: html5ever and markup5ever (`LocalName`, `QualName`) intern every attribute and element name
over 7 bytes in this crate's global table: 4,096 buckets, each a linked list, picked by a hash
whose key is a public constant of the static set. Names crafted to share a bucket (one in 4,096
candidates does, so about 20,000 are found in 9 s) make the chain as long as the names are many,
and each insert walks it: quadratic. Measured through `extract_document` in a release build:
10,000 names 137 ms, 20,000 578 ms, 40,000 2.2 s; 50,000 4 s. A 25 MB page holds millions of
names. Capping attributes per tag would not stop it (the chain is global, so many small tags grow
it the same, and so do element names), which is why the fix is at the table.

1. **`set_hash_seed(seed)`** (new, public). The hash the set uses to pick a bucket is mixed with a
   per-process secret (a splitmix64 finaliser over `hash ^ seed`), so which names collide is
   unknowable without the seed. It is set once; it returns `false` and changes nothing if a seed
   or the first dynamic atom came first, because entries made under another seed would not be
   found again. Seed `0` (the default) is the unmixed upstream hash, so every other consumer of
   the crate behaves as before. The `Entry` stores the mixed hash, which is what `Atom::get_hash`
   (and so `Hash`) returns for a dynamic atom: still one value per string for the life of the
   process, and equality is by pointer or string, so nothing observable changes.
2. **`Atom::unseeded_hash` and `Atom::bucket_of`** (new, public, for tests): the hash a name
   would have without the seed, and the bucket a hash lands in under the seed in force. They let
   `src/xml_attacks.rs` search for colliding names.

`document-parser` calls `set_hash_seed` with a random value (`getrandom` on wasm32, std's
`RandomState` on a host) at the start of every `extract_document` (`seed_name_interning`, once per
isolate). The seed lives as long as the isolate, so names crafted for one request cannot collide
in the next. The table itself persists across requests on a warm isolate, but an entry is removed
when its last atom is dropped (`Atom::drop` calls `Set::remove` at a reference count of zero), and
nothing in a request outlives it, so chains do not accumulate.

An xberg, html5ever or string_cache bump must re-apply this file. The seed is the same fix
upstream would need (a keyed or larger table).
