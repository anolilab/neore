# Patches to roxmltree 0.21.3

Copied from crates.io `roxmltree 0.21.3` (MIT OR Apache-2.0, licences alongside). Dropped: tests,
examples, benches and the changelog; `Cargo.toml` lost their `[[test]]` and `[[example]]` tables.
Wired in by `[patch.crates-io]` in `../../Cargo.toml`. All code changes are in `src/parse.rs`;
the tests for them are `src/budget_tests.rs` (added, and `mod budget_tests;` in `src/lib.rs`).

Why: xberg reads Word styles, OpenDocument, EPUB, OPML, PowerPoint, Office metadata and MathML
with roxmltree, builds its options only as `ParsingOptions { allow_dtd: true, ..Default::default() }`
or calls `Document::parse`, and the parser had no bound on three costs. Budgets therefore have
defaults, set in `impl Default for ParsingOptions`.

1. **Linear duplicate-attribute check** (`resolve_attributes`). The scan over the element's earlier
   attributes is kept for up to 16 attributes; beyond that a `BTreeSet<(local name, namespace URI)>`
   is used. Same key as before (expanded name, so two prefixes of one URI still collide), same
   error, same position, same output. The same for the namespace declarations of one element
   (`own_ns_exists`): a set of the prefixes once there are more than 16.
2. **`ParsingOptions::attributes_per_element: u32`**, default 4096. More attributes, or more
   `xmlns` declarations, on one element: `Error::AttributesPerElementLimitReached`. The
   `u16::MAX` cap of 0.21.3 still applies.
3. **`ParsingOptions::namespace_copies: Option<usize>`**, `None` = `max(1_000_000, 16 x input bytes)`
   per document. Charged: every inherited namespace `resolve_namespaces` looks at and copies into an
   element that declares its own, and the part of each prefix lookup (`get_ns_idx_by_prefix`) that
   scans more than 64 namespaces in scope. A deep chain of declarations with many declaring
   leaves is leaves x namespaces in scope; a deep chain with many prefixed leaves is the same
   through the lookup. Over it: `Error::NamespaceBudgetExceeded`.
4. **`ParsingOptions::entity_expansion_bytes: Option<usize>`**, `None` = `max(8 MiB, 8 x input bytes)`
   per document. Charged: the length of an entity's replacement text every time it is expanded
   (text and attribute values), and the part of each entity lookup that scans more than 64
   declarations. It is on top of the loop detector (depth 10, 255 references per reference), which
   does not bound the total. Over it: `Error::EntityExpansionBudgetExceeded`.
5. The three new `Error` variants have a `Display` and a `pos()`; `ParsingOptions`' `Debug` shows
   the new fields. `get_ns_idx_by_prefix` and `parse_next_chunk` take the budget as a parameter.

On a bump of roxmltree or xberg: copy the new crate over, re-apply the above, run
`cargo test` in this directory and the `xml_attacks` tests in `../..`. Offer change 1 upstream on
its own.
