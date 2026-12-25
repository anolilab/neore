# Document parser

A Cloudflare Worker written in **Rust** (workers-rs 0.9.0 and the xberg crate,
pinned exactly) that extracts text, tables and metadata from PDF, Office,
spreadsheet, HTML, XML and archive files. Design, measured limits and the layout
rules xberg applies are summarised below; user-facing notes in [`docs/services/document-parser.mdx`](../../docs/services/document-parser.mdx).

## Who calls it

Only the Lunora backend, over the `SERVICE_DOCUMENT_PARSER` service binding
(`serviceFetch(ctx, "documentParser")`, through `@neore/service-sdk/document-parser`).
The Worker is **private**: `workers_dev: false`, no route, and Alchemy deploys it
with `workersDev: false`. It has no auth and no env of its own, because the
binding is the only way in. Callers are chat attachment extraction and knowledge
ingestion.

## API

| Route              | Purpose                                                                                          |
| ------------------ | ------------------------------------------------------------------------------------------------ |
| `POST /extract`    | Raw body, `Content-Type` = the document's MIME type -> `{ content, mimeType, tables, metadata }` |
| `GET /health`      | Health                                                                                           |
| `GET /health/live` | Liveness                                                                                         |

- `?format=markdown` returns Markdown (headings, lists, tables). A PDF or PPTX
  comes back as `pages: [{ pageNumber, content }]` with an empty `content`.
  Absent or `plain` is the plain-text response; any other value, or a repeated
  `format`, is a 400.
- The SmartArt text of a DOCX is appended to `content` under a `Diagram text:`
  line, one diagram point per line, in part-number order (`src/diagrams.rs`).
  xberg already reads a PPTX diagram into its slide. The DOCX pass opens at most
  256 diagram parts and decodes at most 2 MB of them compressed and 4 MB
  inflated; text past that is dropped. It is skipped for a package whose zip
  entries share bytes, or with more entries than xberg accepts (10,000).
- A presentation is checked before xberg sees it (`src/slides.rs`), because
  xberg reads a chart or SmartArt part again for every frame that shows it, and
  a notes part for every slide that names it. It is refused like any other
  unreadable document (a 422) with more than 4,096 chart and SmartArt frames,
  with frames and notes that together reread more than xberg's archive limit
  (48 MB of parts, compressed plus inflated, counted once per reference), with a
  slide listed twice, with zip entries that share bytes, or with XML namespace
  declarations the check cannot follow (PowerPoint writes none such).
- XML is read with a patched roxmltree (`vendor/roxmltree/`, changes in its `PATCHES.md`),
  because the cost is in the parser: the duplicate-attribute check was quadratic, every
  element that declares a namespace copied all those in scope, and entity expansion was
  unbounded. `ParsingOptions` has budgets, with defaults, because xberg only ever builds
  its options as `ParsingOptions { allow_dtd: true, ..Default::default() }` or calls
  `Document::parse`: 4,096 attributes (and namespace declarations) per element,
  4 M namespace steps per document (the parts of one request share 4 M,
  with 64,000 left for each part after that) and 1 MiB of entity expansion per document
  (an expanded byte costs about 40 bytes of tree). A part over a budget is refused, not
  truncated. The cases are in `src/xml_attacks.rs`; they need optimised code
  (`cargo test --profile attack-test`, which `test:rust` runs). The shared namespace budget
  is thread-local, which is right on the single-threaded Worker; a multi-threaded native
  server must pass `namespace_copies` per request (a `spawn_blocking` parse would fall back
  to 4 M per document, and a task resumed on another thread would draw on another
  request's pool), or use a process-wide counter with one job per instance. An xberg or roxmltree bump must re-apply `PATCHES.md`.
- Two more costs were outside roxmltree, and are bounded at their own sink the same way.
  xberg copies a JATS or DocBook formula's start tag with a scan per attribute (65,000
  attributes: 5.5 s; about 2 million fit in 25 MB; 700 tags of 4,096 fit in 25 MB: 11 to 18 s),
  so the vendored quick-xml (`vendor/quick-xml/`) ends an attribute iterator after 4,096
  attributes on one start tag, and after a per-request cost budget for wide tags (the attribute at position i of a tag costs
  i, the first 64 are free, 100 million in all: about 12 tags of 4,096 attributes), and counts each cut in a thread-local that only goes up. `extract_document` compares
  it with its value when the request started, and refuses the document (422) if it changed after
  the readers ran, so a cut tag is never used as complete content. A reader that loops over one tag's
  attributes twice (xberg's generic XML reader) is charged once. A deck with one good slide and
  one slide with a shape of more than 4,096 attributes is refused as a whole; it read the good
  slide before. It reaches every reader of quick-xml 0.42 (xberg, calamine,
  `diagrams.rs`, `slides.rs`); a real file has dozens of attributes on a tag. A page with a
  custom element (`<foo-x>`) is repaired with html5ever, whose tokenizer scanned all earlier
  attributes for each new one (65,000: 1.1 s, 200,000: 13 s); the vendored html5ever
  (`vendor/html5ever/`) uses a set past 16 attributes and reads the page exactly as before.
  Names over 7 bytes (attribute or element) are interned in string_cache's global table, which was
  4,096 linked-list buckets under a public hash: N distinct names made chains of N/4096 that each
  insert walked (800,000 plain elements, a 19 MB page: 47.6 s; 800,000 attributes: 28.9 s), and names
  crafted into one bucket were worse (50,000: 3.3 s). The vendored string_cache
  (`vendor/string_cache/`) keeps the table in a growable hash set under a per-isolate seeded hasher
  (`seed_name_interning`), so the cost is linear in the page whatever the names are, and a request
  leaves nothing behind for the next. Nothing is refused or cut.
  `test:rust` runs the vendored crates' own tests. An xberg bump must re-apply all three `PATCHES.md`.
  quick-xml 0.41, which only xberg's citation reader (biblib) uses, is not patched: its
  attribute check is already hashed, and an EndNote record of 65,000 attributes reads in 6 ms.
- Nothing inside a document is extracted (`max_archive_depth: 0`): no embedded
  file, no PDF attachment, and of an archive only its file list and text
  entries. The response never held what xberg found in them.
- A failure carries a status a caller can branch on, never xberg's own wording
  (that stays in the Worker log): `400` for an empty body or an unknown `format`,
  `413` over the size cap (`maxBytes`), `415` for a format it cannot read, `422` for a
  document that is corrupt or refused, `422` with `reason: "no_text"` when the
  document reads but holds no text (a PDF with pages adds `scanned: true`),
  `422` with `reason: "too_many_pages"` (and `maxPages: 600`) for a document of more than 600
  pages, and `500` only for what was not expected. xberg's `processing_warnings` come back
  as `warnings: [{ source, message }]`, absent when empty. `message` is fixed wording
  per source, never xberg's text (that goes to the log).
- Plain text is decoded before xberg sees it (`shape::decode_text`), for `text/plain`
  and for a `text/*` type xberg has no reader for (read as plain text): by
  byte-order mark (UTF-8, UTF-16LE, UTF-16BE), else Windows-1252 when the bytes are
  mostly not UTF-8 (invalid bytes over 2 %, or no valid multi-byte sequence). A
  mostly-UTF-8 body with a stray byte is left to xberg's lossy decode, which keeps
  the text and adds a warning. HTML, XML and CSV keep their bytes: xberg reads their
  own charset (`<meta charset>`, `encoding=`, Shift_JIS/GB18030/Big5 probes).
- Limits, as they stand:
    - File size: 25 MB for a chat attachment; 5 MB for a knowledge document. Markdown output only up to
      5 MiB (`MARKDOWN_EXTRACTION_MAX_BYTES`); a larger file is read as plain text.
    - Pages: 600 (`MAX_PAGES` in `src/lib.rs`, `MAX_EXTRACTION_DOCUMENT_PAGES` in the backend). xberg
      checks `max_pages` for PDF, PPTX and ODP only (this build has no `iwork` or `ocr` feature, so
      Keynote never registers and TIFF answers 415); DOCX, ODT, XLSX and the rest have no page count to check.
      **This is a regression for long documents:** a document of more than 600 pages that read before
      (sparse PDFs, long catalogues or slide exports, knowledge ingest's Markdown-then-plain fallback) is now
      refused. The cap is a heuristic against dense text, not a memory bound: 400 pages of very dense text can
      still run out of memory. Large documents are supported once the container service lands (plan 041). The refusal comes from the page count alone, before any
      text is read (a 967-page PDF in 28 ms at 31 MiB).
    - Time: 60 s of parser CPU (`limits.cpuMs` in `alchemy.run.ts`) and a 60 s deadline on the caller
      (`FETCH_TIMEOUT_LONG_MS`).
    - Memory: about 33 bytes of wasm memory per extracted character (measured 2026-12-25), so the
      128 MB isolate fills at about 3.3 M characters, roughly 950 dense pages. A 9 MB, 967-page PDF
      needed 122 MiB before the request buffer and the JSON response.
- The 25 MB number lives in: `MAX_DOCUMENT_BYTES` in `src/shape.rs`,
  `backend/lunora/lib/document-limits.ts` (also used by the composer through
  `@neore/backend/document-limits`), `backend/lunora/knowledge/ingest.ts`,
  `backend/lunora/agent/extraction.ts`, `backend/lunora/lib/chat-upload.ts`, and the e2e test
  `test/extract.test.ts`. `backend/lunora/lib/document-limits.test.ts` pins that the backend and the
  parser agree.
- The OpenAPI description the SDK is generated from is maintained by hand in
  `packages/service-sdk/openapi/document-parser.json`.
- Output shaping (`src/shape.rs`) is unit-tested on the host: DOCX heading
  attributes are stripped, `null` metadata dropped, and an unsupported `text/*`
  type is retried as `text/plain`.

## Prerequisites

Building needs the Rust toolchain:

```bash
rustup target add wasm32-unknown-unknown
cargo install worker-build --version 0.9.0 --locked
```

`worker-build` downloads wasm-bindgen, wasm-opt and esbuild itself. Where a
firewall blocks that, copies in `PATH` or `~/.cargo/bin` are picked up, or point
`WASM_BINDGEN_BIN`, `WASM_OPT_BIN` and `ESBUILD_BIN` at them. A cold release
build takes about six minutes.

## Build

```bash
pnpm --filter document-parser run build:worker     # -> build/index.js + build/index_bg.wasm
node services/document-parser/scripts/build.mjs --force
```

`scripts/build.mjs` runs `worker-build --release`, then drops the wasm name
section. It is skipped when `build/` is newer than the sources, so
`lunora dev` can call it on every start. Alchemy uploads `build/` as built and
refuses to start without it.

`wrangler.jsonc` calls the build through `pnpm --filter document-parser run
build:worker` and never `./build.sh` or `node scripts/build.mjs` directly: plain
wrangler runs a build command in the caller's cwd, and the backend, CI and the
deploy start from different directories.

## Run it

**Starting the backend needs the toolchain above**, unless
`services/document-parser/build/` is newer than its inputs. In the full stack `lunora dev`
(started by the backend's dev target) runs this Worker inside the backend's own
`wrangler dev` session and has no port of its own.

Alone:

```bash
pnpm dev:document-parser       # from the root; or: pnpm --filter document-parser dev
```

That serves `http://localhost:8792` with the inspector on 9231. Check `ss -lntp`
first; 8788 belongs to the backend.

## Test and lint

```bash
pnpm --filter document-parser test            # cargo test --locked, then the workerd suite
pnpm --filter document-parser test:rust
pnpm --filter document-parser test:worker
pnpm --filter document-parser lint:types
pnpm --filter document-parser lint:eslint
pnpm lint:oxfmt   # from the repository root: formatting is checked repo-wide
```

`test:worker` runs `test/extract.test.ts` through wrangler's test harness against
the **built** module, so build first (`vis run test --projects=document-parser` does that through
the target's `dependsOn`; the package script alone does not). `test/fixtures/` holds the sample PDF, DOCX, PPTX and XLSX files.

The module is about 20 MiB uncompressed (7.5 MiB gzipped) against Cloudflare's 64 MiB cap
(measured on xberg 1.5.5 on 2026-12-11; `ls -l build/index_bg.wasm` after a build re-measures it).
Keep `crate-type = ["cdylib"]` only; adding `rlib` grew it by 2.8 MiB when that was measured on
xberg 1.3.10. Deploys belong to CI (Alchemy); do not run `pnpm deploy`.
