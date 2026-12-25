# Patches to quick-xml 0.42.0

Copied from crates.io `quick-xml 0.42.0` (MIT, `LICENSE-MIT.md` alongside). Dropped: `tests/`,
`examples/`, `benches/`, `Cargo.lock` and `Cargo.toml.orig`; `Cargo.toml` lost its
`criterion`, `regex`, `serde-value`, `serde_derive`, `tokio` and `tokio-test` dev-dependencies and
the `[profile.bench]` table. Kept: `src/`, `Cargo.toml`, `README.md`, the licence.
Wired in by `[patch.crates-io]` in `../../Cargo.toml`. The only code change is in
`src/events/attributes.rs`; its tests are the `attribute_cap` module at the end of that file
(`cargo test --manifest-path vendor/quick-xml/Cargo.toml --lib attribute_cap`, which `test:rust` runs).

Why: xberg's `formula_xml.rs` (`write_start_tag`, JATS and DocBook formulas) copies a start tag
with `event.attributes().flatten()` and checks `written.contains(..)` on a `Vec` for each
attribute, which is quadratic in the attributes of one tag (65,000 attributes: 5.5 s; 130,000: 15 s;
260,000: 52 s; about 2 million in a 25 MB upload: hours). xberg cannot be patched at that size, so the iterator
it reads attributes through ends the tag instead. quick-xml's own duplicate check is already linear.

1. **`MAX_ATTRIBUTES_PER_TAG` = 4,096.** `IterState::next` (behind `Attributes`, `Attributes::html`
   and the serde map reader) returns `None` once a tag has yielded that many items, attributes and
   attribute errors alike, and stays `None`. It is `None`, not an `Err`, because callers read with
   `.flatten()` and would loop on or ignore a repeated error. A tag with exactly 4,096 attributes
   is read in full.
2. **`ATTRIBUTE_COST_POOL` = 100,000,000.** One tag under the cap still costs about 18 ms in xberg's
   scan, and a 25 MB formula can hold 700 of them (11 to 18 s); 5,000 tags of 512 attributes took 2.6 s.
   So the first `ATTRIBUTES_PER_TAG_UNCHARGED` = 64 attributes of a tag are free and the one at
   position `i` after that draws `i + 1` from a thread-local pool (the length of the scan a quadratic
   reader makes for it), refilled by `reset_attribute_budget()` once per request. When the pool is
   empty the iterator ends the tag like the cap does. About 4 ns a unit: the pool is about 0.4 s.
   A reader that iterates one tag's attributes again (xberg's generic XML reader does, twice) is
   charged once: the last charged tag is remembered by its buffer address and length. A different
   tag that reuses that exact buffer right after is not charged. Readers that read into one reused
   buffer do exist (xberg's DOCX, PPTX math, Excel and ODS readers, calamine, and our own
   `slides.rs`), so equal-length tags in a row there share a key and may skip the charge. Those
   readers scan attributes linearly, so a skipped charge costs linear time only, and the cap of
   4,096 per tag still applies to every tag. The one quadratic reader known, xberg's formula
   reader, borrows from the input, so each of its tags has its own address.
   Real tags have a few dozen attributes and never draw; a table of 300 columns and 1,000 rows costs
   45 million.
3. **`attribute_truncations()`.** A thread-local count of the times a cap cut a tag short (another
   attribute or error followed). It only goes up. A caller that has read a tag cannot tell a cut tag
   from a complete one, so it reads the count before and after: `extract_document`
   (`src/lib.rs`, `AttributeCap`) takes it when a request starts, compares it after our own readers
   and after xberg, and refuses the document with a 422 if it changed. Nothing truncated reaches
   the response. A count that cannot be reset cannot be cleared by a request that overlaps this one.
   The pool is refilled per request, so overlapping requests on a thread may spend a little more;
   they cannot hide a truncation. Both are thread-local, which is right on the single-threaded
   Worker; a multi-threaded runtime must read them on the thread that parsed.

Who this reaches: every reader of quick-xml 0.42 in the graph (`cargo tree -i quick-xml@0.42.0`
shows only this copy): xberg (PowerPoint, formulas, and more), calamine (spreadsheets),
xberg-native-pdf and `src/diagrams.rs` and `src/slides.rs`. A real file has at most a few dozen
attributes on a tag (Excel, Word and PowerPoint were checked: about 40 at most).
quick-xml 0.41, which only xberg's citation reader `biblib` uses, is not patched.

An xberg or quick-xml bump must re-apply this file. Offer a cap, or an iterator that reports it, upstream.

## Process-wide counters (native server)

The attribute cost pool and the truncation count of 2 and 3 above are thread-local by default.
`attributes::use_process_wide_attribute_counters()` (one-way, off by default) makes both the
process's: the cost pool is an atomic that is spent with a compare-and-swap and refilled by
`reset_attribute_budget()`, and `attribute_truncations()` reads an atomic that every cut raises
(the thread-local one is raised too). It is for a server whose parses run on threads other than the
one that starts the request: xberg on tokio parses on its own, so the thread that compares the count
never saw the cut. `LAST_CHARGED_TAG` stays per thread: it only keeps a tag from being charged twice,
and a tag read again on another thread is charged again, which is the safe side. The native server
calls it in the child that reads one slice. The Worker does not, and is unchanged.
