# Document parser

A Cloudflare Worker written in **Rust** (workers-rs 0.9.0 and the xberg crate,
pinned exactly) that extracts text, tables and metadata from PDF, Office,
spreadsheet, HTML, XML and archive files. Design, measured limits and the layout
rules xberg applies are in `document-parser.md` (document-parser.md);
user-facing notes in [`docs/services/document-parser.mdx`](../../docs/services/document-parser.mdx).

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
  unreadable document (a 500) with more than 4,096 chart and SmartArt frames,
  with frames and notes that together reread more than xberg's archive limit
  (48 MB of parts, compressed plus inflated, counted once per reference), with a
  slide listed twice, with zip entries that share bytes, or with XML namespace
  declarations the check cannot follow (PowerPoint writes none such).
- The XML of a document is checked before xberg sees it (`src/attributes.rs`),
  because roxmltree, which xberg reads Word styles, OpenDocument, EPUB, OPML,
  PowerPoint, Office metadata and MathML with, checks each attribute of an
  element against the ones before it and copies the namespaces in scope into
  every element it opens. Four elements with 65,000 attributes each took 10 s in
  an ODT, 3 to 6 s in a PPTX, 27 s in an OPML and 80 s in an EPUB (release
  build), and nested namespace declarations took 181 MB from 590 KB. A document
  is refused like any other unreadable document (a 500) when an element has more
  than 512 attributes or 64 namespace declarations
  (`MAX_ELEMENT_ATTRIBUTES`, `MAX_ELEMENT_NAMESPACES`), when more than 128
  namespace declarations are in scope at once (`MAX_NAMESPACES_IN_SCOPE`), when
  the entries of its package share bytes, or when its XML parts together inflate
  to more than xberg's archive limit. The widest element of the Word, Excel,
  PowerPoint and OpenDocument files measured has 36 attributes. Read are Word,
  Excel and PowerPoint (macro, template and slide show types too), OpenDocument,
  EPUB and OPML, every entry of a package that starts as XML, whatever its name or
  encoding (UTF-16 and a declared Latin-1 are decoded as xberg decodes them);
  of an HTML page only its `<math>` elements. XML, SVG, DocBook, JATS and
  FictionBook are read by xberg with quick-xml only, which is linear, so for them
  the check is a second line of defence. The check is linear: attributes are
  counted without the duplicate check, and it stops one past the cap.
- Nothing inside a document is extracted (`max_archive_depth: 0`): no embedded
  file, no PDF attachment, and of an archive only its file list and text
  entries. The response never held what xberg found in them.
- The 25 MB cap is one number in three places: `MAX_DOCUMENT_BYTES` in
  `src/shape.rs`, and `backend/lunora/lib/document-limits.ts` (also used by the
  composer through `@neore/backend/document-limits`).
  `backend/lunora/lib/document-limits.test.ts` pins that they agree.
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
