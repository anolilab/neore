# Patches to html5ever 0.40.1

Copied from crates.io `html5ever 0.40.1` (MIT OR Apache-2.0, licences alongside). Dropped:
`tests/`, `examples/`, `benches/`, `data/`, `Cargo.lock` and `Cargo.toml.orig`; `Cargo.toml` lost its
`[[example]]`, `[[test]]` and `[[bench]]` tables and its dev-dependencies. Kept: `src/`,
`Cargo.toml`, `README.md` and both licences.
Wired in by `[patch.crates-io]` in `../../Cargo.toml`. All code changes are in `src/tokenizer/mod.rs`;
the tests are at the end of that file (`cargo test --manifest-path vendor/html5ever/Cargo.toml --lib`,
which `test:rust` runs).

Why: html-to-markdown-rs reads a page with its own tokenizer, but a page with a custom element
(`<foo-x>`) is repaired with html5ever first, and `Tokenizer::finish_attribute` checked every
attribute of a tag against all earlier ones with `current_tag_attrs.iter().any(..)`: quadratic in
the attributes of one tag (65,000 attributes: 1.1 s; 200,000: 13 s).

1. **Linear duplicate-attribute check.** Up to 16 attributes the scan is kept. Beyond that a
   `HashSet<LocalName>` of the tag's names (seeded from the attributes so far, cleared when the
   tag is emitted or discarded) decides. The same key (the local name), the same first-wins rule,
   the same `Duplicate attribute` error and `had_duplicate_attributes` flag, the same output.

No attribute is dropped or cut, so no refusal is needed: the page reads exactly as before.

The other cost on this path is not in this crate: every attribute and element name passes through
`LocalName::from`, and names over 7 bytes go into string_cache's global table, which was 4,096
linked-list buckets under a public hash: quadratic in the number of distinct names (800,000: 29 to
48 s) and worse for crafted ones (50,000: 3.3 s). That is closed in `../string_cache/PATCHES.md`
(a growable hash set under a seeded hasher); it covers attribute and element names alike.
The tree builder and html-to-markdown-rs's repair step were probed with wide `html`, `body`,
`a`, `img`, `td`, `svg`, `math` and custom elements up to 160,000 attributes: linear.

An xberg or html5ever bump must re-apply this file. The change is offered upstream as its own fix.
