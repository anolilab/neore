# Patches to roxmltree 0.21.3

Copied from crates.io `roxmltree 0.21.3` (MIT OR Apache-2.0, licences alongside). Dropped:
`tests/`, `examples/`, `docs/`, `testing-tools/`, `CHANGELOG.md`, `Cargo.toml.orig` and `Cargo.lock`;
`Cargo.toml` lost their `[[test]]` and `[[example]]` tables. Kept: `src/`, `Cargo.toml`, `README.md`
and both licences. The upstream test `too_many_attributes_on_one_element` (in the dropped
`tests/api.rs`) expected `AttributesLimitReached` for more than `u16::MAX` attributes; with
change 2 an element over 4096 gets `AttributesPerElementLimitReached` first.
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
3. **`ParsingOptions::namespace_copies: Option<usize>`**, `None` = 4,000,000 per document. Charged:
   every inherited namespace `resolve_namespaces` looks at and copies into an element that declares
   its own, and the part of each prefix lookup (`get_ns_idx_by_prefix`) that scans more than 64
   namespaces in scope. A deep chain of declarations with many declaring leaves is leaves x
   namespaces in scope; a deep chain with many prefixed leaves is the same through the lookup.
   Over it: `Error::NamespaceBudgetExceeded`. There is no per-byte term: the copies are 2 bytes
   each, so 4 M is 8 MB. A real 15 MB slide used 2.3 M.
   `set_shared_namespace_budget(Some(n))` (a thread-local, off by default) makes the documents of
   one thread that leave `namespace_copies` at `None` draw from one pool of `n`: each spends what
   it used, and may always use 64,000. The service sets it at the start of each request, so the
   hundreds of parts of one upload share one budget, and clears it (`None`) when the request ends.
   The pool is thread-local by default, which is right on the single-threaded Worker. On a
   multi-threaded native runtime it is wrong both ways: a parse moved to `spawn_blocking` (xberg with
   `tokio-runtime` does) falls back to 4 M per document, and a task resumed on another thread draws on
   another request's pool. So `use_process_wide_namespace_budget()` (one-way, off by default) makes the
   pool the process's: `set_shared_namespace_budget` and every parse then use one atomic, and a parse
   takes what it spent out of it with a compare-and-swap, so parses that run at once cannot overwrite
   each other's spending. The native server calls it in the child that reads one slice of one job, so
   the pool is that slice's. Tests of it are in the document-parser's `xml_attacks`, on the native build.
4. **`ParsingOptions::entity_expansion_bytes: Option<usize>`**, `None` = 1 MiB per document, with
   no per-byte term: an expanded byte costs about 40 bytes of tree. Charged: the length of an
   entity's replacement text every time it is expanded (text and attribute values), and the part
   of each entity lookup that scans more than 64 declarations. It is on top of the loop detector
   (depth 10, 255 references per reference), which does not bound the total. Only `allow_dtd: true`
   reaches it (EPUB packaging); real packaging files declare no entities. Over it:
   `Error::EntityExpansionBudgetExceeded`.
5. The three new `Error` variants have a `Display` and a `pos()`; `ParsingOptions`' `Debug` shows
   the new fields. `get_ns_idx_by_prefix` and `parse_next_chunk` take the budget as a parameter.

On a bump of roxmltree or xberg: copy the new crate over, re-apply the above, run
`cargo test` in this directory (CI runs it through `test:rust`) and the `xml_attacks` tests in `../..`. Offer change 1 upstream on
its own.
