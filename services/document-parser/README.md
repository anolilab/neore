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
- Speaker notes and page furniture (`src/furniture.rs`). Pages are read for a PDF or a deck in plain
  mode too, but a plain response has no `pages`. A slide's non-blank speaker notes follow its text
  under a `Notes:` line, in `content` (plain) and in the slide's page (Markdown). The notes are
  cleaned like comments (control and bidi characters out, line starts that Markdown would read as a
  block escaped), a note that only repeats its slide's text is left out, and notes that would take
  the text past the content cap are cut with a `notes` warning. A note line that starts with `Notes:`, `Comments:` or `Diagram text:` is escaped, and a blank slide's notes in plain text are labelled `Notes (slide N):`. The plain text keeps xberg's order
  and spacing; a blank slide's notes are placed by rebuilding the text from the slides.
  A PDF's running header or footer that names the page is cut: a line in the first or last two
  non-empty lines of a page that holds a page token and, with each digit
  run replaced by `#`, is in the same band on at least 3 pages and half of the pages. A whole
  document of 2 to 5 pages needs more than half. The odd and the even pages are also judged as two
  groups, each with that share of its own size, so an alternating layout (`Page 3 | Title` on even
  pages, `Title | Page 3` on odd ones) is cut on every page. The tokens are: `Page 3`, `Seite 3`,
  `S. 3`, `p. 3`, `Pag. 3`, `Página 3` (also `Page 3 of 10`, `Seite 3 von 10`), the whole line
  `3 of 10`, and a bare number (`3`, `- 3 -`, `[3]`, `(3)`, `3/10`). A bare number counts only when
  it keeps one constant distance below the page's own place in the document (a resumed read's
  offset included) on the repeating pages: 0 for a numbered document, 2 after two unnumbered cover
  pages. A list of years or steps has no constant distance and is kept. `(3)` and `[3]` are clause
  or footnote markers more often than page numbers, so they count only as a whole line in the last
  lines of a page, never at its top. A PDF the
  container reads in one slice counts as a whole document; a part of a longer document (a slice or a resumed
  read) with fewer than 3 pages cuts nothing. xberg already strips verbatim repeats
  (`strip_repeating_text`); a page number defeats that. Other lines that change by page (`Invoice No. 1001`, `§ 2`, `Figure 3`, `Chapter 4`, `Report - 3`) are content and stay, as are table rows,
  headings, lines over 100 characters or ending like a sentence, and a page is never left empty.
  Plain `content` is rebuilt from the pages (joined by a blank line) only when a line was cut. In
  a sliced read the rule is applied to each slice.
- Footnotes and hidden text (`content_filter` in `config()`, set where it has an effect: DOCX,
  `.doc` and a PDF read as Markdown). A footnote's text is kept, since a qualifier in a footnote
  can reverse the sentence it hangs on. xberg 1.5.5 already kept the footnotes of DOCX, ODT and
  RTF with its defaults (DOCX and ODT as a `[^n]:` definition after the body, matching the
  markers in Markdown; RTF as text after the body), and the tests pin that: `include_footnotes`
  is what keeps the notes of a PDF's structured reader and of a `.doc`. Text Word hides
  (`w:vanish` on a run, a character style, a paragraph style or the document defaults) is
  dropped, because a reader never sees it and a model would obey it. Headers, footers and
  watermarks stay off. Any filter moves xberg's PDF reader onto its structured path (re-reads
  every page, joins the lines of a paragraph, and on an OCR build skips the checks of the flat
  path), so a PDF read as plain text gets none, and no footnote handling. A body sent as
  `application/octet-stream` that starts with `%PDF-` is read as a PDF; any other gets the filter.
- The reviewer comments of a DOCX are appended to `content` under a `Comments:` line, one per
  line as `Author: text` (`src/comments.rs`), so they do not read as text of the document.
  xberg would write them as unmarked paragraphs after the body, with a `[cmt:n]` marker in the
  text. Other formats keep xberg's own comment handling. A comment is data from the file's
  author, so the author (at most 80 characters) and the text are collapsed to one line without
  control or invisible formatting characters, and a leading `#`, `>`, `-`, `*` or `+` is
  escaped. Text hidden in a comment is left out by the same rules as xberg applies to the body
  (`w:vanish` is a toggle: a value on the run is final, else the document default is the start
  and the paragraph style, or the default paragraph style when there is none, and then the
  character style each flip it when on; `basedOn` is followed; `w:vanish` inside a tracked
  formatting change does not count). A leading `#`, `>`, `-`, `*`, `+`, `|`, `[`, or a number
  followed by `.` or `)` on a line is escaped. The pass reads `word/comments.xml` and `word/styles.xml`,
  each at most 1 MB compressed and 2 MB inflated, under the same zip checks as the diagram pass;
  a part over the cap, or nested more than 256 levels (read no further), puts a `comments` entry in `warnings` (and drops the comments if it is
  the styles part, which would otherwise let hidden text through).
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
  is thread-local, which is right on the single-threaded Worker; the native server counts it for
  the whole process instead (see "Native server"). An xberg or roxmltree bump must re-apply `PATCHES.md`.
- Two more costs were outside roxmltree, and are bounded at their own sink the same way.
  xberg copies a JATS or DocBook formula's start tag with a scan per attribute (65,000
  attributes: 5.5 s; about 2 million fit in 25 MB; 700 tags of 4,096 fit in 25 MB: 11 to 18 s),
  so the vendored quick-xml (`vendor/quick-xml/`) ends an attribute iterator after 4,096
  attributes on one start tag, and after a per-request cost budget for wide tags (the attribute at position i of a tag costs
  i, the first 64 are free, 100 million in all: about 12 tags of 4,096 attributes), and counts each cut in a counter that only goes up (per thread on the Worker, per process in the native server). `extract_document` compares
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
- A failure carries a status a caller can branch on, never xberg's own wording: that can
  quote the document, so the Worker does not log it either, only the kind of error (a
  panic is still logged as it is, by the `worker` crate's own hook). `400` for an empty body
  or an unknown `format`, `413` over the size cap (`maxBytes`), `415` for a format it cannot read, `422` for a
  document that is corrupt or refused, `422` with `reason: "no_text"` when the
  document reads but holds no text (a PDF with pages adds `scanned: true`),
  `422` with `reason: "too_many_pages"` (and `maxPages: 600`) for a document of more than 600
  pages, and `500` only for what was not expected. xberg's `processing_warnings` come back
  as `warnings: [{ source, message }]`, absent when empty. `message` is fixed wording
  per source, never xberg's text; the log gets the same two.
- Plain text is decoded before xberg sees it (`shape::decode_text`), for `text/plain`
  and for a `text/*` type xberg has no reader for (read as plain text): by
  byte-order mark (UTF-8, UTF-16LE, UTF-16BE), else Windows-1252 when the bytes are
  mostly not UTF-8 (invalid bytes over 2 %, or no valid multi-byte sequence). A
  mostly-UTF-8 body with a stray byte is left to xberg's lossy decode, which keeps
  the text and adds a warning. HTML and XML keep their bytes: xberg reads their
  own charset (`<meta charset>`, `encoding=`).
- A `text/csv` or `text/tab-separated-values` body is decoded before xberg too
  (`shape::decode_delimited`), because xberg's own guess reads Windows-1252 German as a CJK
  charset (`Straße` came out as `Stra遝`). The order: a byte-order mark (UTF-8 dropped in place,
  UTF-16LE/BE decoded); UTF-16 without a mark (zero bytes on
  alternating positions in the first 4 KB); UTF-8, kept as it is (one with a stray byte too,
  which is replaced); else a legacy charset from `chardetng` (Mozilla's
  detector, no domain hint, first 256 KB). Its CJK answers (Shift_JIS, EUC-JP, GBK, Big5,
  EUC-KR) count only when the body decodes cleanly into CJK characters (Han, kana, Hangul, CJK and
  full-width punctuation, full-width forms, half-width katakana) and does not have
  the shape of Western text (accents inside Latin words); otherwise Windows-1252. chardetng
  cannot tell a two-line Shift_JIS file from Windows-1250, so Shift_JIS is tried by the same
  test, plus a lead byte in 0x81 to 0x9F (or nothing but half-width katakana) and at least twice
  as many high bytes as ASCII letters, when it answers a Western or Cyrillic single-byte
  charset (half-width katakana are the same bytes as Cyrillic capitals, so a Shift_JIS file of nothing but half-width katakana reads as Windows-1251 where chardetng says so, and all-capital Russian reads as Russian; one kanji in the file is enough for Shift_JIS). DOS code page 850 is chosen when Windows-1252 would
  read a letter inside a word as a symbol (`ö` is 0x94, a quote mark, in 1252; an apostrophe, dash or ellipsis does not count) and 850 reads
  none that way; a CP850 file whose only accented letters are also letters in 1252 reads as 1252. A code page 850 body is decoded into a buffer of exactly its UTF-8 size, counted first and refused past the cap, and handed to xberg without a copy. The detected charset is in the response as `metadata.charset` (`utf-8`, `utf-16le`,
  `windows-1252`, `ibm850`, `shift_jis`, and so on). Decoded text
  past `MAX_TEXT_BYTES` (32 MB, also xberg's `max_content_size`) is a `413` with
  `reason: "text_too_large"`: Windows-1252 can triple in UTF-8, which the cap on the body
  does not bound. The native server applies its own `max_content_size` instead. HTML, XML
  and Markdown are decoded inside xberg, which this cap
  does not reach.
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

- Presentations (ODP). xberg 1.5.5 reads a LibreOffice-made ODP as `page1`, `page2` and, at best, the
  speaker notes: the text of a `draw:custom-shape` is lost
  ([upstream issue 5137](https://github.com/xberg-io/xberg/issues/5137)). `src/odp.rs` reads `content.xml`
  itself, on the Worker and the native server alike: every `text:p` and `text:h` of a `draw:page`, in document
  order, one slide per block. Notes (`presentation:notes`), forms (`office:forms`) and hidden text
  (`text:hidden-paragraph`, `text:hidden-text`) are left out, and `text:s` runs are capped. The part is bounded as the DOCX
  readers' are (16 MiB inflated, 4 MiB compressed, depth 256, 1 MiB of text per slide, the slide count under `max_pages`, entries that share
  bytes refused), and a cap that is hit says so in a `warnings` entry (`odp`). It is used only when some line of the slides is
  not in xberg's own text (compared by its letters and digits, so Markdown emphasis does not matter): then the
  slides come first, and what xberg has beyond them (its notes) follows under `Notes:`. An ODP that xberg reads
  completely is left as it was.

## Native server

The same extraction, in a container, for documents the Worker cannot hold: no 25 MB or 600-page
cap, 20,000 pages and 2 GiB instead. Plan 041 (documents on Cloudflare Containers) is the design;
this is its step 2. The front Worker, the Durable Object and the Alchemy resource are step 3 (`services/document-jobs`), deployed and
**not wired to the backend yet**. The wasm Worker above is unchanged and stays the default build.

Cargo features: `worker-rt` (default: the Worker's entry points), `native` (the axum server; xberg's
`excel` and `tokio-runtime` instead of `excel-wasm`, and `email`) and `ocr` (adds Tesseract and images; implies `native`).
Everything below that is "native" or "OCR" is behind those features: the wasm dependency tree is the same as before
(`cargo tree --target wasm32-unknown-unknown` is identical), and the Worker's only change is the ODP reader above. The
native build is always `--no-default-features --features native`: the default features carry
`worker-rt` and `excel-wasm`, which have no place in it. The library is a `cdylib` only (an `rlib`
grows the wasm), so `src/bin/server.rs` compiles `lib.rs` as a module, and `src/native/` is the server.

### Build and run

```bash
cd services/document-parser
cargo build --locked --profile native --no-default-features --features native --bin server
docker build -t neore-document-parser .                          # about 180 MB
docker build --build-arg OCR=1 -t neore-document-parser:ocr .    # adds Tesseract (eng, deu), the page-orientation model and images
docker run --rm -p 18080:8080 neore-document-parser
```

The image has two stages (`rust:1-bookworm`, then `debian:bookworm-slim` with `qpdf`), runs as a
non-root user and has a `HEALTHCHECK` (`server --healthcheck`). It needs no internet and holds no
credentials. The server stops on SIGTERM. Without Docker, run the server on a port of your own:
`PORT=18080 cargo run --profile native --no-default-features --features native --bin server`
(it needs `qpdf` on `PATH`).

### API

| Request                                                                                            | Answer                                                                                                                                                                                                         |
| -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /health`                                                                                      | `{ status: "ok", activeJobs, ocr }`                                                                                                                                                                            |
| `PUT /jobs/{id}/parts/{n}`                                                                         | One part of the file, the body streamed to `/tmp/jobs/<id>/parts/<n>` and never held in memory. At most 64 MiB (413 above). Parts are numbered from 0; a part sent again replaces the first. `{ part, bytes }` |
| `POST /jobs/{id}/extract?format=plain\|markdown&mime=<type>&ocr=0\|1&parts=<count>[&fromPage=<n>]` | Joins the parts `0..parts` (`parts` is required), then streams NDJSON events. `fromPage` goes on from a page (see below)                                                                                       |
| `DELETE /jobs/{id}`                                                                                | 204. Cancels the job, kills its child process and deletes its files                                                                                                                                            |

`id` is `[A-Za-z0-9_-]{1,64}` and a part number is up to six digits; anything else is a 400, so no
path leaves the jobs directory. A job's files are deleted when it ends, however it ends.
`extract` answers 200 once it starts, and every later failure is an `error` event; before that: 400
(bad id, `format`, `ocr`, a missing `parts` or one over the most parts a job has; `ocr=1` on an image
built without OCR) and 404 (no parts).

**One job per instance, with a bounded disk.** The instance is one job's (plan 041, decision 1a), and the
server enforces it:

- A `PUT` for a new id while another job's files exist is a 409. The instance is free again when that
  job ends, is deleted, or expires.
- A job's parts may not total more than 2 GiB (`DOC_PARSER_MAX_JOB_BYTES`): a `PUT` over it is a 413,
  counted while the body streams (a replaced part is counted once it has replaced the first, so both
  are on disk until then), and its bytes are given back. A job has at most 33 parts (2 GiB over 64 MiB,
  and one); a higher number is a 400.
- A job that was uploaded to and not extracted within 15 minutes (`DOC_PARSER_UPLOAD_TTL_SECS`) is
  deleted. At start the server deletes everything under `/tmp/jobs`.
- Once `extract` has started, a `PUT` or a second `extract` is a 409; an `extract` while a part is still
  arriving is a 409 too.
- The server holds one event line at a time for a client, and at most 600 MiB of one child's output
  (`DOC_PARSER_MAX_CHILD_OUTPUT_BYTES`; over it the job ends with `422 output_too_large`).

**There is no authentication.** Anyone who can reach the port can upload, read and delete jobs. Keep
it reachable only from the one Durable Object that drives it: the container has no public route, and
the front Worker is the only caller (step 3). Never publish its port.

Events, one JSON object per line:

```text
{"type":"meta","pages":6,"slices":3,"mimeType":"application/pdf","ocr":false}
{"type":"slice","from":1,"to":2,"pages":[{"pageNumber":1,"content":"…"}],"content":"","tables":[…],"warnings":[…],"mimeType":"…","metadata":{…}}
{"type":"done","pages":6,"readPages":6}
{"type":"error","status":422,"reason":"too_many_pages","error":"Too many pages","details":"…","maxPages":20000}
```

`{"type":"ping"}` also arrives every 5 seconds (`DOC_PARSER_PING_SECS`) while a job runs: a slice can be silent for two
minutes, and a write that fails is how the server learns the client has gone. A reader ignores it.

- `meta.pages` is the PDF's page count, `null` for any other type. `slices` is how many `slice` events follow.
- A `slice` is what `POST /extract` returns for those pages (same fields and shaping), plus `from` and `to`:
  the document's pages it covers. **Page numbers are the document's**, continuous across slices,
  also on `tables[].pageNumber`. A paged document in Markdown carries `pages`; in plain mode, and for
  every other type, the text is in `content` and there is no `pages`. `metadata` is that slice's (its page numbers and boundaries count from 1 within the slice), and
  `warnings` is absent when there are none. A
  document that is not a PDF is one slice, `from` 1 and `to` its last page or slide (1 if it has none).
  A table that runs across a slice boundary arrives as one table per slice, and what xberg
  decides by comparing a page with the rest of its read (which line is a heading, which text repeats
  on every page as a running header or footer) is decided within the slice.
- `error` has the Worker's failure kinds and statuses: `415 unsupported_format`, `422 unreadable`
  (corrupt or refused), `422 too_many_pages` (`maxPages`), `422 no_text` (`scanned: true` for a PDF
  with pages), and `500 extraction_failed`. The native ones: `422 timeout`, `422 job_timeout`,
  `422 memory_limit`, `422 cpu_limit`, `500 slice_crashed` (the child died), `400 missing_part`, and
  `422 too_many_ocr_pages`, and `422 output_too_large`. Running out of memory is `memory_limit` when the allocator or the read
  reports it, but a child that runs out of address space can also die another way (a thread that
  cannot start), and that is `slice_crashed`. After an `error` the stream ends; slices already sent stand.
- `no_text` only closes a job in which **every** slice was empty. A blank or scanned stretch among
  text is an empty `slice` event, and the job is `done`.

### Slicing

A PDF over the slice size is cut with `qpdf --empty --pages in a-b -- slice.pdf` (which drops the
objects a slice does not use: memory stays flat, 97 MiB for 4,397 pages), each slice is read on its
own, its file is deleted once read, and a `slice` event is sent. The slice size is 200 pages, and 10
when OCR is on (`DOC_PARSER_SLICE_PAGES`, `DOC_PARSER_OCR_SLICE_PAGES`). A PDF qpdf cannot count
(corrupt, encrypted) is read whole, so xberg gives the failure and the status, as for any document.
Slicing costs about 1.6 times the wall time of a whole read and buys flat memory, progress, cancel and
a checkpoint per slice.

### Resuming from a page

`fromPage=<n>` (1 or more; 0 is a 400) makes a PDF job read only from page `n`: slices wholly before it are not cut or read, and the one
that holds it starts there. Page numbers stay the document's, `meta.slices` counts the slices that remain, and `done.readPages` the pages
read. A caller whose container was killed sends the parts again and asks for `fromPage = last stored slice's to + 1`
([`services/document-jobs`](../document-jobs/README.md)). A job resumed this way never answers `no_text`: the pages before were the caller's.
A document with no page count (not a PDF, or one qpdf cannot count) ignores it and is read whole.

### Email (`message/rfc822`, `application/vnd.ms-outlook`)

`.eml` and `.msg` are read by xberg's `email` reader. The text is the headers a reader sees first (Subject, From,
To, CC, Date), then the body (HTML is turned into text; Markdown keeps bold and lists), then an `Attachments:`
list of names and sizes. With `max_archive_depth: 0` no attachment is opened, nested messages included: an
attachment's bytes are never read as a document, with one exception: the text bodies of an attached
`message/rfc822` are joined into the email's body by xberg's reader (`collect_nested_message_text`), before this
server sees the text, and `max_archive_depth` does not switch that off. They cannot be told apart from the body
afterwards, so they stay in the text. What xberg also writes (BCC, Reply-To, Message-ID, In-Reply-To,
References, List-*) is cut from the text and from `metadata` (`src/native/email.rs`): BCC is a name the other
recipients never saw, and the rest is routing detail. An email over 64 MiB is refused (`413 email_too_large`):
xberg decodes each attachment of a message to size it.

The `email` feature also registers xberg's **PST** reader, which copies the whole file to a temporary file. A PST
is refused (`415 unsupported_format`), by its type and by its first bytes (`!BDN`), so that reader never runs;
`.eml` and `.msg` write nothing. Whatever else writes a temporary file (Tesseract does) lands in the job's own
directory: a child gets `TMPDIR=<jobs dir>/<id>`, deleted with the job, and not the instance's `/tmp`.

### Images (OCR build)

PNG, JPEG, TIFF and WebP are read with Tesseract when the request has `ocr=1`; without it an image has no text
(`no_text`). The format is told from the first bytes, not from the declared type, since xberg prefers a content
signature: a PNG sent as `application/octet-stream` is a PNG, and GIF, BMP, JPEG 2000, HEIF, AVIF, JBIG2, PNM
and BigTIFF are `415 unsupported_format`. Before any pixel is decoded the pixel count of the image (of **every
frame** of a TIFF) is read from its header and refused over 100 megapixels (`422 image_too_large`, with the size in
`details`), and a TIFF over 40 frames is refused (`422 too_many_frames`): a TIFF is one slice, a frame costs
about 2 s of OCR at half a vCPU, and a slice has 120 s. A TIFF with JPEG compression (Compression 6 or 7) is
refused (`422 unsupported_image`): the decoder sizes its strip by the JPEG's own header, not by the directory's, so
a 1 MB file declaring 1x1 pixels could hold a 16384 x 16384 JPEG. A BMP is refused whatever its reserved bytes hold. Each frame is a page (`pageOutcomes`).
The pictures inside a DOCX or PPTX are not read as pages of their own (`ocr_embedded_images: false`), which
would go past the OCR page cap.

### OCR

"OCR on" is the request's `ocr=1` on an image built with the `ocr` feature, and nothing else. Without it
xberg's OCR is off (`disable_ocr`) in an `ocr` build, so a scan answers `no_text` as on the Worker and a slice
never takes minutes. With it, a job may have at most 2,000 pages in all (`too_many_ocr_pages`, 422, from the page
count before any slice is cut), and a slice is 10 pages (`DOC_PARSER_OCR_SLICE_PAGES`).

What is set, and where it comes from (`ocr_config` in `src/lib.rs`):

- **Which pages are read.** xberg's own triage, `OcrStrategy::Auto`: a PDF page goes to Tesseract only when its
  text layer is missing or fails the quality checks (a visible page label and nothing else under a full-page picture,
  glyphs no font maps to characters, letters that are no language), and a scanner's good invisible text layer is
  kept (it costs milliseconds, not seconds). `ScannedPages` would read that layer again, so it is not used. Tests
  cover five cases in both formats (`native/ocr_tests.rs`), since Markdown reads a PDF by another path.
- **Languages: `eng+deu`.** `DOC_PARSER_OCR_LANGUAGES` (`+`-joined traineddata names) changes them for a
  measurement or another market. Measured through the server, in the image, `--cpus 0.5 --network` internal, on one German page
  (umlauts, ß, §, thousands separators; `scripts/make-scan-fixtures.sh` makes the first two scans, the others are the same page
  degraded further, 150 down to 75 DPI, skewed, blurred, noisy, JPEG 35 to 55), by character accuracy against the known text:

    | model set (Debian package)    | clean 200 DPI | degraded 150 DPI | 3 harder scans   | 6 more degraded scans, mean | s a page |
    | ----------------------------- | ------------- | ---------------- | ---------------- | --------------------------- | -------- |
    | `eng+deu`                     | 100.00%       | 100.00%          | 100, 94.0, 100   | 98.83%                      | 0.8-1.1  |
    | `Latin` (script model, 90 MB) | 100.00%       | 100.00%          | 100, 94.0, 100   | 98.83%                      | 1.5-1.8  |
    | `deu`                         | 99.83%        | 99.83%           | 99.8, 93.8, 99.8 | 98.77%                      | 0.8-1.1  |
    | `eng`                         | 81.30%        | 82.16%           | 75, 76, 75       | not run                     | 0.8-1.1  |

    `eng+deu` and the single `Latin` script model read the same and `Latin` took 1.9 times as long, so the script
    model is not installed. `eng` alone loses the umlauts and turns ß into `fs`.

- **216 DPI** (`images.target_dpi`; xberg's default is 150). `auto_adjust_dpi` is off, so the scan's own density does
  not change it.
- **Confidence.** xberg returns every word with its confidence (`element_config`, `min_confidence: 0`, so doubtful
  words are counted and not dropped). A word under 60 is doubtful. More than 5% of a page's words doubtful makes the
  page `degraded` (`doubtful_words`; `mostly_doubtful` when more than half are) and adds one `ocr-confidence`
  warning to the slice; a mean confidence under 60 is `degraded` too (`low_confidence`).
- **Rotation: 90, 180 and 270 degrees are straightened, offline.** `auto_rotate: true` turns on xberg's
  `auto-rotate-tract` classifier (the `ocr` feature enables it, `native` and the Worker do not): a pinned PP-LCNet
  model on tract, a pure-Rust runtime with no ONNX runtime library, sorts each page as turned 0, 90, 180 or 270
  degrees and straightens it before Tesseract reads it. The model file (`v2/classifiers/PP-LCNet_x1_0_doc_ori.onnx`,
  6.8 MB, from xberg's model repository at a pinned revision) is downloaded while `Dockerfile.ocr` builds, checked
  against its SHA-256, and kept in `/opt/xberg-models` (`HF_HOME`); the image runs with `HF_HUB_OFFLINE=1`, so nothing
  is fetched at run time. `HF_HOME`, `HF_HUB_CACHE` and the two offline variables are among what the child process
  keeps of the environment. With the offline switch on and the file missing or the wrong size, the server **refuses to
  start** (`src/native/orientation.rs`), so a turned page is never left unstraightened without a word; with the switch
  off it logs that the model is downloaded on first use. Slight skew (a degree or two) is not this model's job and is
  left to Tesseract. Tesseract's own orientation detection (`psm: 1`) is not on: as a setting for every page it was
  slower (1.4 against 0.9 s a page) and made one degraded scan worse (68% against 93%). One limit: xberg records the
  orientation once per document, and a classifier that fails on one page only logs a `tracing` warning and reads that page
  as it lies, so the response cannot say which page went unrotated. The startup probe covers the common cause (a model
  that cannot load at all), not a failure on a single page.
- **Cancel.** xberg's `cancel_token` is honoured between pages (a test cancels 300 ms into a 3-page PDF and gets
  `Cancelled`; the page in hand finishes first), and the server kills the child as soon as the client leaves or the
  job is deleted, so a cancel never waits for a slice. What a slice timeout (`extraction_timeout_secs`) loses is the
  whole slice: hence 10 pages, not 25. Measured at 0.5 vCPU, 216 DPI: 1.3 to 1.9 s a page for a full A4 scan, so
  a 10-page slice is about 20 s of the 120 s budget (2.35 s a page was the 150 DPI figure of the plan 041 spike).
  Cutting a slice with qpdf cost 22 ms from a 1,000-page file. A 2,000-page job is 200 slices, and
  `services/document-jobs` keeps 200 small entries.

### Page outcomes

A slice event of a PDF or an image carries what became of each of its pages:

```json
{
    "pageOutcomes": {
        "succeeded": 8,
        "empty": 1,
        "degraded": 1,
        "failed": 0,
        "pages": [
            { "page": 2, "outcome": "empty", "reason": "blank" },
            { "page": 9, "outcome": "degraded", "reason": "mostly_doubtful" }
        ]
    }
}
```

`failed`: xberg recorded an OCR failure no other route recovered (`ocr_failed`), or returned no entry for the page
(`dropped`: a page xberg drops silently counts as failed, not as blank). `degraded`: text was read badly
(`ocr_failed_recovered`, `doubtful_words`, `mostly_doubtful`, `low_confidence`). `empty`: no text and nothing wrong
(`blank`). Pages that are not `succeeded` are listed (at most 200 a slice) by the document's page number; the counts
are always complete. The Worker never sends the field. `services/document-jobs` adds the counts of every slice to the
manifest as `pageOutcomes`, and the `degraded` and `failed` pages (at most 500) as `problemPages`.

### Limits

|                    | Worker         | Native                                                                                               |
| ------------------ | -------------- | ---------------------------------------------------------------------------------------------------- |
| Pages              | 600            | 20,000 (`DOC_PARSER_MAX_PAGES`), from the page count; OCR 2,000 per job (`DOC_PARSER_MAX_OCR_PAGES`) |
| `max_archive_size` | 48 MiB         | 2 GiB                                                                                                |
| `max_content_size` | 32 MiB         | 512 MiB per slice                                                                                    |
| Wall time          | 60 s CPU       | 120 s per slice (xberg `extraction_timeout_secs`, and the child is killed 30 s after), 2 h per job   |
| Memory             | 128 MB isolate | `RLIMIT_AS` 3 GiB per child and per qpdf (`DOC_PARSER_MEMORY_LIMIT_BYTES`), for a 4 GiB instance     |
| CPU                |                | `RLIMIT_CPU` 600 s per child (`DOC_PARSER_CPU_LIMIT_SECS`)                                           |

What stays as it was: the compression ratio, `max_files_in_archive`, XML depth and entity length, the
patched roxmltree, quick-xml and html5ever caps, the deck frame and reread caps, the DOCX diagram caps
and `max_archive_depth: 0`. The deck reread budget (`MAX_REREAD_BYTES` in `src/slides.rs`) is its own
48 MiB: raising `max_archive_size` does not raise it.

### Isolation and cancel

Each slice is read in a child process of the same binary (`server --extract-slice`), under
`RLIMIT_AS` and `RLIMIT_CPU`, and qpdf runs under the same two, `RLIMIT_FSIZE` (no file past a job's
2 GiB) and a wall time of 300 s a call (`DOC_PARSER_QPDF_TIMEOUT_SECS`). Both start with an empty
environment but `PATH`, `TESSDATA_PREFIX`, `OMP_THREAD_LIMIT`, `DOC_PARSER_OCR_LANGUAGES` and the Hugging Face cache variables (`HF_HOME`, `HF_HUB_CACHE`, `HF_HUB_OFFLINE`) (and the child gets `TMPDIR`, its job's directory), and the child gets its arguments as
one JSON line on stdin, not on a command line other processes can read. qpdf copies a slice's streams
as they are (`--stream-data=preserve`): the same slice, a quarter of the time. A crash or an exhausted limit gives an
`error` event for that job and does not touch the server. The child cancels itself (xberg's
`CancellationToken`) when its stdin closes, so one whose server died stops by itself. A client that
disconnects, or `DELETE /jobs/{id}`, cancels the job: the child is killed, qpdf too, and the files go.
The deployment model is one job per instance (the isolation between two people's files is the
instance, not the user), and `/tmp/jobs` is the instance's own disk.

**XML budgets.** The patched roxmltree's shared namespace pool and the patched quick-xml's attribute
cost pool and truncation count are thread-local by default. xberg on tokio moves a parse to threads
of its own, so the thread that starts a request is not the one that parses it, and the per-thread
count would never be seen. The child therefore calls `roxmltree::use_process_wide_namespace_budget`
and `quick_xml::events::attributes::use_process_wide_attribute_counters` at start: the counters are
the process's, which is the job's, because a child reads one slice. The 4 M namespace pool is per
slice, not per job. The two functions are one-way and off by default: the Worker is unchanged. The
`xml_attacks` tests run on the native build with the same switch (`cargo test --no-default-features
--features native --profile attack-test xml_attacks -- --test-threads=1`).

#### Threads and address space

`RLIMIT_AS` counts every thread's reserved address space, not only what it touches: a stack
(2 MiB for a Rust thread, 8 MiB for a C one) and, under glibc, a malloc arena of 64 MiB for each
thread that allocates (up to 8 per core). A pool sized by the host's core count therefore made the
same document fit under a 1 GiB limit on 2 cores and not on 8. The child and its helpers no longer
follow the host: the pools get `min(cores, 4)` threads, the cores being `available_parallelism()` (it reads
the affinity mask and the cgroup CPU quota). That number is xberg's `max_threads` (rayon, ONNX) and the
child's `TOKIO_WORKER_THREADS` (xberg's shared tokio runtime exists before it reads `max_threads`, so
only the variable caps it); the child calls `mallopt(M_ARENA_MAX, 2)` and qpdf gets
`MALLOC_ARENA_MAX=2`. Tesseract is linked without OpenMP, so `OMP_THREAD_LIMIT` has no effect on the
child. Measured on the 12-core build host with a 1 GiB limit, the child's peak virtual size fell from
1.0 GiB (at the limit) to well under half of it. Do not raise the memory
limit to hide a pool that grew: look at `VmPeak` and `Threads` in `/proc/<pid>/status` of a child first.

### Test

```bash
cargo test --locked                                            # the Worker's build, as before
cargo test --locked --no-default-features --features native   # the same unit tests on tokio, plus tests/native_server.rs (also `pnpm test:native`)
cargo clippy --locked --all-targets -- -D warnings             # and with --no-default-features --features native
TESSDATA_PREFIX=<dir with eng, deu, osd> HF_HOME=<cache with the orientation model> HF_HUB_OFFLINE=1 cargo test --locked --no-default-features --features native,ocr   # the OCR build; its OCR tests skip, saying so, without the data (the rotation tests also without the model)
```

The OCR tests (`src/native/ocr_tests.rs`) read the German scans in `test/fixtures/` (`bash scripts/make-scan-fixtures.sh`
regenerates them; it needs ImageMagick 7 and Liberation Serif, and the JPEG is not byte-for-byte reproducible). An OCR build needs `cmake` and libclang to compile
Tesseract. One test, `omits_warnings_when_there_are_none`, is ignored in the OCR build: an OCR build warns about a PDF page without
text even with OCR off (xberg 1.5.5, also on main).

`tests/native_server.rs` runs the real binary on a loopback port. Its slicing tests need `qpdf` (they
fail, not skip, when `CI` is set). The tests of a child that crashes or hangs use mime types that
only a debug build knows. CI runs them in the `rust-native` job of `test.yml`, builds the image and
sends a PDF through it. The OCR image is built and measured by hand, not in CI. `test:native` is not
part of `test:rust` because the `rust-worker` job has no qpdf, and the slicing tests fail, not skip, when `CI`
is set and qpdf is missing.

### Local development

`lunora dev` has no container support for services, so the parser Worker cannot run the container
there. The front Worker ([`services/document-jobs`](../document-jobs/README.md)) forwards to a native server
you start yourself (`PORT=18080 cargo run …`, or `docker run -p 18080:8080 …`) when `DOC_PARSER_DEV_URL` is set. Or call the
server directly with `curl`:

```bash
curl -X PUT --data-binary @test/fixtures/two-pages.pdf localhost:18080/jobs/demo/parts/0
curl -X POST 'localhost:18080/jobs/demo/extract?format=markdown&mime=application/pdf'
```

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

## Accuracy corpus

`test/corpus/` is a small frozen set of documents (about 20 KB), each with the text the parser is expected
to give. `src/accuracy.rs` runs `extract_document` over every file with the Worker's config, in plain and
Markdown, and fails when a `mustContain` phrase is missing, a `mustNotContain` one is present, the page or
table count moves, or the Markdown or the plain text is not exactly `<name>.expected.md` or
`<name>.expected.txt` (after whitespace is normalised; xberg is pinned, so a looser bar lets a changed word or
price pass). It prints a per-case table, with a Levenshtein ratio for information only. It runs in
`test:rust`, so CI runs it.

- The inputs are generated by `python3 scripts/make-corpus.py` (standard library only, deterministic).
  Nothing private or downloaded is committed.
- `<name>.expected.json` holds the decisions of a person; `<name>.expected.md` and `.expected.txt` hold the
  parser's output (Markdown and plain) when that was last reviewed.
- A `knownDefects` entry in the JSON (`present`, `absent` or `tables`, and `fixedBy`) records a defect of today's
  output on purpose. The run asserts it is still there, and fails the day it is fixed: move it to `mustNotContain`
  or `mustContain` and re-record.
- `scripts/make-corpus.py` also runs in the `rust-worker` CI job into a temp directory and is compared with the
  committed inputs, so an input cannot drift from its generator.
- After a deliberate change of output, run `UPDATE_CORPUS=1 cargo test accuracy` and **review the diff before
  committing it**: the run rewrites the expected files and so accepts whatever the parser gives. It rewrites the
  files even when other checks fail.

Edge-case ledger (what each case guards; every case is a row of the one test,
`accuracy::accuracy_corpus_matches_its_expectations`):

| Case                     | Guards                                                                                                                                                                                         |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pdf-two-columns`        | the left column is read before the right one, not line by line across the gutter                                                                                                               |
| `pdf-running-headers`    | a running header that names the page (`Riverbank Survey - Page N`) is in neither the Markdown nor the plain text (the `Part N` labels under it stay), and the page count stays 3               |
| `pdf-table-across-pages` | a table that continues on page 2 is kept, with its header row repeated; known defect: today it is two tables                                                                                   |
| `docx-footnote-comment`  | headings, the footnote text and the comment text are kept. Known defects: the hidden run is still in the output, and comments come out as `[^cmtN]` notes (#1717 moves them under `Comments:`) |
| `xlsx-two-sheets`        | each sheet is its own heading and table                                                                                                                                                        |
| `pptx-notes`             | one page per slide, each with its speaker notes under a `Notes:` line, in the plain and the Markdown output                                                                                    |
| `odp-two-slides`         | a LibreOffice-style ODP (its text in `draw:custom-shape`) gives its slide text, not xberg's `page1`, `page2`; the speaker notes follow under `Notes:`. See "Presentations (ODP)"               |
| `csv-utf8`, `csv-utf16`  | UTF-8 and UTF-16 (with a BOM) text give the same table                                                                                                                                         |
| `csv-cp1252-german`      | German umlauts and ß from cp1252 are not mojibake. The short case below keeps the misreading on record                                                                                         |
| `csv-cp1252-short`       | three lines of cp1252 are misread as GBK (`M黮ler`); known defect, fixed by #1717                                                                                                              |
| `csv-shift-jis`          | Japanese text from Shift_JIS                                                                                                                                                                   |
| `epub-two-chapters`      | the spine order and a heading per chapter                                                                                                                                                      |
| `html-table`             | a table keeps its rows, and script text is dropped                                                                                                                                             |
| `pdf-scanned`            | an image-only page is `no_text` with `scanned: true` on the Worker build (no OCR)                                                                                                              |

Known gaps found on 2026-12-25, written here as expected failures and **not** tested:

- A cp850 text whose word starts with `Ö` is read as another charset.
- Mac Roman text is not recognised.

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
