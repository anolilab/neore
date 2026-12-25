# Patches to string_cache 0.11.0

Copied from crates.io `string_cache 0.11.0` (MIT OR Apache-2.0, licences alongside). Dropped:
`tests/` (`small-stack.rs`), `examples/` (`simple.rs`), `Cargo.lock` and `Cargo.toml.orig`;
`Cargo.toml` lost its `[[example]]` and `[[test]]` tables, and the `malloc_size_of` and
`parking_lot` dependencies (the first only fed `malloc_size_of_dynamic_set`, removed with the
bucket array; the second only guarded the buckets). Kept: `src/`, `Cargo.toml`, `README.md` and
both licences. Wired in by `[patch.crates-io]` in `../../Cargo.toml`. Code changes are in
`src/dynamic_set.rs` (rewritten), a one-line re-export in `src/lib.rs`, and the removal of the
`malloc_size_of` impl in `src/atom.rs`; the tests are at the end of `src/dynamic_set.rs`
(`cargo test --manifest-path vendor/string_cache/Cargo.toml --lib`, which `test:rust` runs).

Why: html5ever and markup5ever (`LocalName`, `QualName`) intern every attribute and element name
over 7 bytes in this crate's global table. Upstream's table is 4,096 linked-list buckets picked by
a hash whose key is a public constant. Two costs follow, both quadratic in the names:

- N distinct names make chains of about N/4096 that every insert walks, with nothing crafted:
  through `extract_document` in a release build, 800,000 plain elements (a 19 MB page) took 47.6 s
  and 800,000 plain attributes (12.8 MB) took 28.9 s.
- Names crafted into one bucket (one candidate in 4,096 collides) make it worse: 40,000 took 2.2 s
  and 50,000 took 3.3 s.

A cap per tag cannot bound either, because the table is global and element names have no tag.

1. **The table is a growable `HashSet` behind one `Mutex`**, looked up by the string, under a
   SipHash keyed with a per-process seed. An insert is constant time on average whatever the
   number of names, and which names collide is unknowable without the seed. Refcounted removal
   (an entry is freed with its last atom), pointer-equality atoms, the static-first lookup, and
   `Atom::get_hash` / `precomputed_hash` (still the static set's hash, one value per string for
   the life of the process) are as upstream. The upstream race where an entry at count zero is
   found while another thread waits to free it is handled by replacing it in the set; `remove`
   frees the old entry without touching the new one.
2. **`set_hash_seed(seed)`** (new, public). It must come before the first dynamic atom; it
   returns `false` and changes nothing otherwise (the table is built under one seed). Without a
   call the table seeds itself from std's `RandomState` and two addresses, which is OS-random on a
   host and weak on wasm32, where the caller should set a seed.

`document-parser` calls `set_hash_seed` with `getrandom` (wasm32) or std's `RandomState` (host) at
the start of every `extract_document` (`seed_name_interning`, once per isolate), and logs when the
random source fails or the seed came too late. The table persists across requests on a warm
isolate, but an entry is removed when its last atom is dropped, so a request leaves nothing
behind and cannot slow the next.

An xberg, html5ever or string_cache bump must re-apply this file.
