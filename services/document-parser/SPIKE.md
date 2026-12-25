# Spike: document parser on Cloudflare Containers

Measured 2026-12-25 on a 12-core host, `docker run --cpus 0.5 --memory 4g`, one fresh container per
row, peak = `memory.peak` of the container cgroup (includes page cache of spooled files), xberg
`=1.5.5`. Run `scripts/spike-measure.sh <image> <file> <query>`. Test PDFs are not committed
(`bench-data/` is git-ignored).

## Measurements

| Run                                                                                       | Peak memory                                                              | Wall time             | Characters out        |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | --------------------- | --------------------- |
| `huge.pdf` (41.9 MB, 4,397 pp) whole                                                      | 496 MiB                                                                  | 27.7 s                | 15.1 M (15.4 MB JSON) |
| `huge.pdf`, 200-page slices, qpdf                                                         | **97 MiB**                                                               | 43.4 s                | 15,116,604            |
| `huge.pdf`, 200-page slices, lopdf `prune_objects` (slicer in a child process, whole run) | 1,738 MiB                                                                | 102.2 s               | 15,116,604            |
| `p1800.pdf` (19.5 MB, 1,978 pp) whole                                                     | 327 MiB                                                                  | 10.3 s                | 6.9 M                 |
| `p1800.pdf`, 200-page slices, qpdf                                                        | 57 MiB                                                                   | 13.8 s                | 6,801,879             |
| `scanned-big.pdf` (200 pp), image without OCR                                             | 74 MiB                                                                   | 0.2 s                 | 0                     |
| `scanned-big.pdf`, image with Tesseract eng+deu                                           | 193 MiB                                                                  | 470.8 s (2.35 s/page) | 696,752               |
| 500 MB body to `POST /upload`                                                             | server RSS 9 MB (`VmHWM`); cgroup peak 505 MiB is reclaimable page cache | 2.7 s                 | n/a                   |

Images: `neore-document-parser:spike` 178 MB, `neore-document-parser:ocr` 338 MB (left on the host).
The wasm Worker still builds (28.4 MB wasm before `wasm-opt`).

## Answers

1. **Native server.** `src/server.rs` (axum 0.8, already in the registry; tokio comes with xberg) is a
   second bin, `server`, that includes the crate's `lib.rs` as a module and calls `extract_document_with`,
   which is `extract_document` plus an optional `CancellationToken`; `extract_document` keeps its signature
   and delegates. Structure: Cargo features. `worker-rt` (default, makes `worker` optional) gates the
   workers-rs entry points in `lib.rs`; `native` (`--no-default-features --features native`) swaps
   `xberg/excel-wasm` for `xberg/excel` and adds `xberg/tokio-runtime`, axum, tokio and lopdf; `ocr` adds
   `xberg/ocr`. Trade-off: a lib+bin split would need `rlib`, which grew the wasm by 2.8 MiB
   (see `Cargo.toml`); the feature route keeps `cdylib` only, at the cost of the bin pulling `lib.rs` through
   `#[path]` (it compiles the shared code twice, once per target) and of `cfg` noise in `lib.rs`. The plan's
   step 2 can instead make `lib.rs` a real lib once the wasm Worker is removed (decision 4). `cargo test
--locked` (75 tests) and the wasm lib build pass after the change.
2. **Dockerfile.** Two stages (`rust:1-bookworm`, `debian:bookworm-slim` with `qpdf`), user `parser`
   (uid 10001), `EXPOSE 8080`. 178 MB without OCR (under the plan's 400 MB). The OCR variant
   (`--build-arg FEATURES=ocr --build-arg OCR=1`, adds `tesseract-ocr` eng and deu) compiles: 338 MB. The
   200-page scanned PDF gets text through xberg's default fallback (no `ocr` config needed): 696,752
   characters at 2.35 s per page on half a vCPU (470 s for 200 pages), 193 MiB. Without OCR the same file
   yields 0 characters. So OCR needs a page cap and the per-slice wall time (120 s in the plan) must be
   below 51 pages at this speed; use slices of about 25 pages for scanned pages.
3. **Memory and time.** qpdf slicing keeps the peak flat: 97 MiB for 4,397 pages, 57 MiB for 1,978 (target
   under 300 MiB met, whatever the file size). The whole file is not the problem on 4 GiB: 496 MiB at
   4,397 pages, and faster (27.7 s against 43.4 s, since qpdf is spawned 22 times). Slicing pays off
   through checkpoints, progress and a bounded peak, not through a saved OOM at this size. The lopdf slicer
   loads the whole document once and clones it per slice, so its own peak is 1.7 GiB on the 42 MB file
   (it is not flat) and it is slower (102 s): use qpdf. Output equals the whole run's: 15,116,604 characters
   sliced; the whole run's JSON is 15.4 MB. Not checked: page-number continuity and tables on a slice edge.
4. **Local dev.** Not run (backend not started). From source: `backend/lunora.config.ts` declares a
   service only as `{ dir }`; `lunora dev` (`@lunora/cli`, `plan-*.mjs`) starts `wrangler dev` with one
   `--config` per sibling Worker. `@lunora/cli` has no container or Durable Object handling for services
   (its only "container" is the `--target node` image output). So a container-backed service would work
   only if `wrangler dev` itself starts the container from a `containers` entry in the service's own
   wrangler config (needs local Docker); I did not verify that. Fallback: the service dir keeps a small TS
   Worker, `worker/index.ts`, that `fetch`es `http://localhost:18080` when `env.DEV_PARSER_URL` is set (the
   native server run by `cargo run --no-default-features --features native --bin server` with `PORT`, or
   `docker run -p`), and uses the container class when deployed.
5. **Body size.** The server streams the body to a temp file chunk by chunk: a 500 MB body used 9 MB of
   process RSS and finished in 2.7 s. The cgroup peak (505 MiB) is page cache of the written file and is
   reclaimable. The 100 MiB documented cap on a DO to container request body is not verified here; that
   needs the preview deploy of step 1 (not run: no deploys allowed).
6. **Cancel.** Works within one slice. The handler holds the receiver of the NDJSON channel in the response
   body; a client disconnect closes it, `tx.closed()` fires, the `CancellationToken` is cancelled, and
   xberg's page loop returned `Xberg(Cancelled)` for the slice in hand (test: curl killed after 8 s into
   the 4,397-page run; log `client gone: cancelling`, `slice 601-800 failed: Xberg(Cancelled)`; container
   CPU 0.00 % one second later; the job's temp dir is removed on drop). A non-sliced `/extract` also cancels
   on a dropped handler future (`CancelOnDrop`), but xberg checks the token only in page loops, so a
   non-PDF runs to its end. The plan's child-process-with-`RLIMIT_AS` isolation is not built here.

## Not run

Preview deploy (100 MiB DO-to-container body, rollout), `wrangler dev` with a container, page continuity
and slice-edge tables, the child-process isolation, the other formats in the container, a second run of
each row.
