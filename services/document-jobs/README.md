# Document jobs

The front of the document-parser container (plan 041, step 3). A Cloudflare Worker and a Durable Object that read a
document from the backend's R2 bucket, send it to a container running the native server of
[`services/document-parser`](../document-parser/README.md) ("Native server"), and store what comes back: one JSON file per
slice of pages, a manifest, and progress messages on a queue.

**Off by default, and dark where it is deployed.** The deploy declares none of it unless the repository variable `DOCUMENT_JOBS_ENABLED` is `true` (see "Deploy" and "Location"). Where it is, the backend binds it as `SERVICE_DOCUMENT_JOBS` (`lunora.config.ts`) and consumes its queue, but sends it a document only for a person with the PostHog flag `documentParserJobs`, and only with `DOCUMENT_JOBS_SECRET` set ("The backend" below). Every other document is still read by the wasm `document-parser` Worker over `SERVICE_DOCUMENT_PARSER`, with its 25 MB and 600-page limits. The web progress chip and cancel button are a later step.

Why a service of its own and not a folder of `services/document-parser`: that package is a Rust crate whose tests need the
Rust toolchain and a built wasm module. This one is TypeScript on Workers, with its own dependencies (`@cloudflare/containers`),
and its tests and lint run with nothing but Node. The image it deploys is built from `../document-parser`.

## How a job runs

```text
backend ──POST /jobs──▶ Worker (this package) ──getByName(jobId)──▶ ExtractionJob (Durable Object)
                                                                        │ one container instance per job
        queue document-extractions ◀── progress / done / failed ───────┤   (standard-1: ½ vCPU, 4 GiB, 8 GB disk)
                                                                        ├─ R2 get(range) ─▶ PUT /jobs/{id}/parts/{n}   (64 MiB each)
        R2 extracted/<fileId>/… ◀── slices, manifest ──────────────────┤─ POST /jobs/{id}/extract ─▶ NDJSON events
                                                                        └─ DELETE /jobs/{id}, then stop or destroy
```

- **One instance per job.** `getByName(jobId)` names a Durable Object, and its `@cloudflare/containers` base class starts a
  container for it. No two files share a process, memory or disk. The container has no route and no internet
  (`enableInternet = false`); the Durable Object is the only way in, and this Worker is the only way to the Durable Object.
- **The run outlives the call.** `POST /jobs` answers 202 as soon as the job is stored; the run goes on in the object, started with
  `ctx.waitUntil`, so it does not end when the backend hangs up. `waitUntil` does not by itself keep a Durable Object in memory, and
  the `durable_object_io_tasks_prevent_eviction` flag (set on the Worker) holds pending I/O for 15 minutes at most. What keeps the
  object going for a job of up to two hours is the alarm loop `@cloudflare/containers` runs while its container is up, together with
  this package's watchdog schedule below. An alarm handler is not an option for the run itself: it is capped at 15 minutes.
- **A lost run starts again.** A schedule (`watchdog`, every 30 s while the job is open) starts the run again when the object has
  none (it was evicted, or the run ended in an error), ends a stream that has been silent for two minutes (the native server pings
  every 5 s), fails a job past two hours, and sends a final message that did not get out. A restart sends every part again (a new
  instance holds nothing) and reads from the page after the last stored slice: `fromPage=<pagesDone + 1>` on the extract, which the
  native server skips to. Page numbers stay the document's. A document with no page count is read whole again, and its slice is
  written over itself. Five interruptions in a row with no slice between them fail the job with `container_failed`. The watchdog is set again after every tick, whatever the tick does (`Container.alarm` drops a schedule whose callback threw), and is cleared only when the job is over and its last message is out.
- **A slice is written to R2 before it is recorded.** A kill between the two only makes that slice be read again.

## API

Every call needs the shared secret in `x-internal-secret` (constant-time comparison); without it, or when the Worker has no
secret, the answer is `401`. The Worker is `workersDev: false`, with no route.

| Request                                                  | Answer                                                                                                                                                               |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /jobs` `{ jobId, key, fileId, mime, format, ocr }` | `202` with the status. `200` when the job exists (a failed one is read again from its last slice). `409` when `jobId` belongs to another file. `400` for a bad body. |
| `GET /jobs/:id`                                          | `200` with the status, `404` for a job that was never made                                                                                                           |
| `DELETE /jobs/:id`                                       | Cancels. Drops the stream, deletes the container's copy, destroys the instance. `200` with the status, `404` for an unknown job. Slices already stored stay.         |

`jobId` is `[A-Za-z0-9_-]{1,64}` (a path segment of the native server). `fileId` is `[\w:.-]{1,128}` without `..`. `key` is the R2 key
of a stored file in the backend's bucket, so a caller cannot make this Worker read `extracted/` or anything else (the container never sees R2). Two shapes are accepted, each bound to its `fileId`:

- a chat file, `agent-files/<sha256>/<uuid>` (or the older `agent-files/<sha256>`, `backend/lunora/lib/chat-file-key.ts`), with a `fileId` that does not start with `knowledge:`;
- a knowledge file, `knowledge/<userId>/<id>`, only with `fileId` `knowledge:<userId>:<knowledgeFileId>` of the same user (`<userId>`, `<id>` and `<knowledgeFileId>` are each `[\w-]{1,64}`).

`format` is `plain` or `markdown`. `ocr` is a boolean.

The status:

```json
{
    "jobId": "j1",
    "key": "…",
    "fileId": "f1",
    "mime": "application/pdf",
    "format": "markdown",
    "ocr": false,
    "pagesTotal": 4397,
    "pagesDone": 800,
    "slicesDone": 4,
    "state": "running",
    "reason": null,
    "startedAt": 1766000000000,
    "updatedAt": 1766000123000
}
```

`state` is `queued`, `running`, `done`, `failed` or `cancelled`. `pagesTotal` is 0 until known (a document that is not a PDF has no
page count until it is read). `pagesDone` is the last page of the last stored slice. `reason` is set when `state` is `failed` or `cancelled`.

Reasons: the native server's (`too_many_pages`, `too_many_ocr_pages`, `no_text`, `unreadable`, `unsupported_format`, `timeout`,
`job_timeout`, `memory_limit`, `cpu_limit`, `slice_crashed`, `output_too_large`, `extraction_failed`) and this Worker's: `too_large` (the
object is over 2 GiB, or a part was refused with 413), `not_found`, `empty`, `cancelled`, `job_timeout` (past two hours),
`container_failed`, `bad_request`, `bad_event`, `slice_too_large` (one event line is over 8 MiB).

## The backend

`backend/lunora/agent/extraction-jobs.ts` calls it for chat files and `backend/lunora/knowledge/extraction-jobs.ts` for large knowledge uploads
(`lib/document-jobs-client.ts` is the client). What follows is the chat file's path.

- **The gate.** `extractDocumentText` submits a file here when the flag `documentParserJobs` is on for the person who uploaded it (or asked for the retry; read through `lib/feature-flag.ts`: off on any failure), the `documentJobs` binding is present and `DOCUMENT_JOBS_SECRET` is not empty. Otherwise, and when submitting fails for any reason, the file is read with `/extract` as before. The flag decides only whether a job is submitted: the queue consumer applies every message, so a job in flight still lands after the flag is turned off. A file a job read, or one a job is reading, is left alone whatever the flag, the binding and the secret say, so uploading the same bytes again never restarts, abandons or deletes anything of a job's. A file the parser read is read again without the flag, as before. The parser's own read starts only on a row it may take (never one a job completed, nor, when the gate failed and saw nothing, one a job is reading) and writes only while the row names the job id its start left (none, or `abandoned:<id>`), whatever the row's status: a job that starts while the parser reads owns the result, and what the parser finds (a failure included) is dropped, while two overlapping reads of a file with no job end as they did before jobs existed (the last write wins). The rules are the table above `markExtractionProcessing` in `agent/files.ts`. The messenger is not moved yet.
- **A job starts in the row.** A mutation writes a fresh `chatFiles.extractionJobId` (random), `processing` and the start time first; only then is `POST /jobs` called, from the row's own `storageId` and media type, `format: "plain"` (what `/extract` returns without a format) and `ocr: false`. The progress (`extractionProgress`) is on the row and in `getChatFileExtraction` (`progress`, `cancellable`); `cancelChatFileExtraction` fails the row as `cancelled` and has `DELETE /jobs/:id` called. When the Worker parser reads a file that had a job, the row stops naming it (`abandoned:<id>`): no stop is offered for that read, and the old job is stopped.
- **The queue.** `documentExtractions` (`backend/lunora/queues.ts`) validates a message's shape and ids (a malformed one is logged and acked) and hands it to `consumeExtractionMessage`, which applies it in one mutation: a progress that does not go forward, and any message after the row left `processing`, are dropped. A message for a job the row does not name, a row that is gone or being deleted, a job the row failed, or a row that is already `completed` (the parser read it, or another upload's job did) is an **orphan's**: its `done` or `failed` empties `extracted/<fileId>/<jobId>/` (never the text the row names), and a progress has the Worker told to stop it, at most once every ten minutes. `done` takes a lease there (the claim's own expiry); the text is then read from the manifest and slices in R2, in page order, one slice at a time (at most 250 slices an assembly: the Worker sends 100 for a 20,000-page PDF, and the cap keeps the invocation under its subrequest limit), and written to `extracted/<fileId>/<jobId>/text.txt` with an 8 MiB multipart upload, in the shape the other readers expect (the first 256 KB in the row, the object named by `extractedTextKey`). The slices and manifest are then recorded for deletion and deleted apart; so is what a job wrote when its `failed` is applied (recorded right after the failure is written, so a failed purge is retried by the sweep; the two writes share no transaction, so when the record throws, a redelivered message empties the output as an orphan's, and the scheduled check empties it itself once the row no longer waits for the job).
- **A lost message.** A check is scheduled with each job. It runs 3 minutes later and then every 3 minutes, and one that finds no message for
  the last 5 minutes asks `GET /jobs/:id` and settles the row (a lost `failed`, a job the Worker does not know), hands a lost `done` to the same consumer on the jobs queue (so the assembly never runs in the scheduled check, and a crashed one is retried by the next check once its lease has lapsed), and refreshes the row's sign of life while the job runs. It logs its own errors and schedules the next check exactly once: the scheduler retries a job that throws, which would start a second chain. A row with a job and no sign of life for 20 minutes reads as failed (`unavailable`) and offers "Try again", which starts a new job and cancels the old one.
- **Erasure.** Deleting a chat file (the unused-file sweep, `crons.ts`, production only) tells a job it may have started to stop, whatever the row's status (a given-up run's id is in its marker), retried by the scheduler until the Worker answers, and empties `extracted/<fileId>/`. A job that is created after that (the stop reached the Worker before the job did) is stopped when its submit returns, and by its own late messages.
- **Up to 10 at a time.** The container has `maxInstances: 10`; the backend does not limit the jobs it submits, so more than ten at once would fail with `container_failed` after about a minute and be shown as "The document reader is not available" (retryable). The flag's rollout is what keeps this low for now.

## Queue: `document-extractions`

One message per progress step (at most every 3 seconds) and one for the end of the job. The shape, `ExtractionMessage` in
[`src/messages.ts`](src/messages.ts):

```text
interface ExtractionMessage {
    type: "progress" | "done" | "failed";
    jobId: string;
    fileId: string;
    pagesDone: number;
    pagesTotal: number; // 0 while unknown
    reason?: string; // on "failed"
}
```

A cancelled job ends with `failed` and `reason: "cancelled"`. The final message is sent again by the watchdog until the queue takes
it, so a consumer must treat a message as at-least-once: apply `done` or `failed` once per `jobId`, and ignore a `progress` message that arrives after it (progress is not ordered with the end, and a redelivery can come late). There is a dead-letter queue (`document-extractions-dlq`) and no consumer: the backend's check on each job covers a message that gives up.

## R2 layout

Written to the same bucket the document is read from (`FILES`, the backend's `neore-backend-files`), per file **and per job**, so two jobs on one
file never overwrite each other:

```text
extracted/<fileId>/<jobId>/slices/<from>-<to>.json   one native-server `slice` event, as sent (pages, content, tables, warnings, metadata)
extracted/<fileId>/<jobId>/manifest.json             on done only
extracted/<fileId>/<jobId>/text.txt                  the assembled text, written by the backend (not by this Worker) when a job is done and long
```

The manifest: `{ fileId, jobId, mime, format, ocr, pagesDone, pagesTotal, totalChars, slices: [{ from, to, key, chars }] (in page order),
warnings: [{ source, message }] (distinct; at most 20 kept per slice and 100 per job), completedAt,
pageOutcomes?: { succeeded, empty, degraded, failed } (the slices' counts of a PDF or an image, added up), problemPages?: [{ page, outcome: "degraded" | "failed", reason }]
(in page order, at most 500; the counts are complete, the list is not) }`. `pageOutcomes` and `problemPages` are absent when the native server sent none. The backend deletes the slices and the manifest once its row holds the text. A failed or cancelled job leaves its slices and
no manifest. A job whose slices all hold no text (a scan, also one read in several runs) ends `failed` with `no_text`. Erasing a file erases
`extracted/<fileId>/` too (the backend does).

## Limits

| Limit       | Value                                                                                                                                                                                                                                                                |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Object size | 2 GiB, from the R2 object's size, checked before any byte is read (`too_large`)                                                                                                                                                                                      |
| Part        | 64 MiB (a request body to a container is capped at 100 MiB)                                                                                                                                                                                                          |
| Pages       | 20,000 (the native server: `too_many_pages`); OCR 2,000 (`too_many_ocr_pages`)                                                                                                                                                                                       |
| Job         | 2 hours from acceptance (`job_timeout`); a slice 120 s, in the native server                                                                                                                                                                                         |
| Event line  | 8 MiB in bytes: the Durable Object has 128 MB, and a line is held as bytes, then decoded and parsed (`slice_too_large`); a line is written to R2 before it is decoded                                                                                                |
| Instances   | 10 at a time (`maxInstances`). With none free the container start answers 503, which counts as an interruption: a job that finds no slot in about a minute (five tries, backed off 2 to 16 s) fails `container_failed`, so the backend must admit at most 10 at once |
| OCR         | `ocr: true` reads pages with no text with Tesseract (English, German). The image has it; the server caps it                                                                                                                                                          |

## Local development

The Worker is listed in `backend/lunora.config.ts` (`documentJobs`), so the backend has the `SERVICE_DOCUMENT_JOBS` binding and `lunora dev`
runs the Worker inside the backend's session ("Run it with the backend" below). To run the Worker alone, against a native server you start yourself
(no Docker is needed for the Worker):

```bash
# 1. a native server: Docker, or cargo (needs qpdf)
docker run --rm -p 18080:8080 neore-document-parser
#    PORT=18080 cargo run --profile native --no-default-features --features native --bin server   (in services/document-parser)

# 2. this Worker, on 8793
cd services/document-jobs
echo 'INTERNAL_SECRET=dev-secret' > .dev.vars
pnpm dev:local
```

`pnpm dev:local` binds `LocalExtractionJob`, which is `ExtractionJob` without the `Container` base class and always sends to
`DOC_PARSER_DEV_URL` (set to `http://localhost:18080` in `wrangler.jsonc`; change it there or in `.dev.vars`). The base class throws in
its constructor when the runtime has no container for the class, so a Durable Object that extends it cannot run without Docker. The
real `ExtractionJob` also forwards to `DOC_PARSER_DEV_URL` when it is set, and starts and stops nothing then. The variable is never bound
by the deploy. `pnpm dev:container` (`wrangler dev --env container`) runs the real class in its container and builds
`../document-parser/Dockerfile.ocr`, which needs Docker; it has not been run.

`wrangler dev` has no Durable Object jurisdictions, so the job's object is not pinned to the EU there. `src/router.ts` goes on without the
pin only for that error and only with `ENVIRONMENT=development`, which `wrangler.jsonc` sets and the deploy does not.

Send it a document from a second shell, also in `services/document-jobs`. The key has the shape of a stored chat file,
`agent-files/<sha256>/<uuid>`; any other shape is a `400`:

```bash
key="agent-files/$(printf '0%.0s' {1..64})/00000000-0000-0000-0000-000000000000"
pnpm exec wrangler r2 object put "neore-files/$key" --file ../document-parser/test/fixtures/two-pages.pdf --local
curl -H 'x-internal-secret: dev-secret' -H 'content-type: application/json' localhost:8793/jobs \
  -d "{\"jobId\":\"demo\",\"key\":\"$key\",\"fileId\":\"demo\",\"mime\":\"application/pdf\",\"format\":\"markdown\",\"ocr\":false}"
curl -H 'x-internal-secret: dev-secret' localhost:8793/jobs/demo
# once "state" is "done": extracted/<fileId>/<jobId>/manifest.json
pnpm exec wrangler r2 object get neore-files/extracted/demo/demo/manifest.json --local --pipe
```

Start the native server with `DOC_PARSER_SLICE_PAGES=1` to see a short PDF go through in several slices. A second `POST` with the same
`jobId` answers with the stored job: use a new one to read again.

### Run it with the backend

Start the native server, not `pnpm dev:local`: the backend's session runs the Worker, with the same R2 bucket and queue names
(`neore-files`, `document-extractions`). A `pnpm dev:local` beside it keeps its own local state and shares neither.

- `services/document-jobs/.dev.vars`: `INTERNAL_SECRET=<a value>`.
- `backend/.dev.vars`: `DOCUMENT_JOBS_SECRET=<the same value>`.
- The per-user flags `documentParserJobs` (chat files) and `knowledgeParserJobs` (knowledge uploads over 5 MB) are asked of
  `POST <POSTHOG_HOST>/flags?v=2`, and only when `POSTHOG_API_KEY` is set. To turn them on, set any key and point `POSTHOG_HOST` in
  `backend/.dev.vars` at a server of yours that answers
  `{"flags":{"documentParserJobs":{"enabled":true},"knowledgeParserJobs":{"enabled":true}}}`.
- The web app does not start PostHog under `vite dev`, so its knowledge drop zone stays at 5 MB there.

## Location

**Not settled: keep the feature off until it is.** Owner decision: EU only before go-live.

- Done: the job's Durable Object is made in the EU jurisdiction (`env.ExtractionJob.jurisdiction("eu")` in `src/router.ts`; only local development goes without it, see "Local development"), as the
  backend's own objects are (`.jurisdiction("eu")` in its schema). The jurisdiction is fixed when an object is first made, so it must not change
  once jobs exist. The bucket is pinned by `DATA_JURISDICTION`.
- **The container instance is pinned to the EU** with `schedulingPolicy: "default"` and `constraints: { jurisdiction: "eu" }` on the
  `ExtractionJob` container in `alchemy.run.ts`. Cloudflare's [Placement](https://developers.cloudflare.com/containers/concepts/placement/)
  docs: "Container placement uses the jurisdiction of its associated Durable Object to determine eligible locations". The
  `durable_object` policy therefore also places by the DO's EU jurisdiction, but it "does not support application-level regional
  constraints or application-level EU and US jurisdiction settings", so it cannot set the application's own; the `default` policy
  can, with `jurisdiction = "eu"` (EEUR and WEUR). Alchemy 2.0.0-beta.81 types `constraints` as `{ tier?: number }` only, but passes it,
  and `schedulingPolicy`, unchanged to the API (the config carries one typed extension for it). The docs also say a container and its
  Durable Object are not guaranteed to run in the same place, and that a restart may move a container.
- **EU image registry.** With a jurisdiction, wrangler pushes to `eu.registry.cloudflare.com`; Alchemy pushes to `registry.cloudflare.com`
  unless `registryId` is set, so the container sets `registryId: "eu.registry.cloudflare.com"` (Alchemy uses it as the registry host
  for the push, the credentials and the image reference). Known: the docs say the jurisdiction "does not determine" where images and
  snapshots are stored. Not known: where they are stored with the EU registry; it may be the EU, and nothing here proves it. The image
  holds the parser, not a document. Untested on a real account: whether the credentials call accepts the EU host.
- **Check it on staging before go-live** (below). A few calls are evidence, not proof: a restart may move the container. Do not set
  `DOCUMENT_JOBS_ENABLED` for production until it has passed. Document text goes through that instance.

### Check where the container runs (staging)

The native server's `GET /health` reports `placement` (`country`, `location`, `region`) from the variables the runtime sets inside a
container (`CLOUDFLARE_COUNTRY_A2`, `CLOUDFLARE_LOCATION`, `CLOUDFLARE_REGION`); `null` when none is set, as on a laptop. The Worker's
`GET /placement` starts the container of a fixed object (`placement:probe`, in the EU jurisdiction like every job; not a valid job id)
and returns what `/health` says, with `durableObjectId`. It needs the secret like every route, and it needs a URL, which the Worker only
has while the probe switch is on and the stage is not `production`. On a workers.dev host it answers `GET /placement` only; every other
route is a 404.

1. On the `staging` environment set the **variables** `DOCUMENT_JOBS_ENABLED=true` and `DOCUMENT_JOBS_PROBE=true`, and the
   **secret** `DOCUMENT_JOBS_SECRET`. The probe is off unless both variables are `true`, and never on `production`.
2. Run Deploy for staging. The Worker is then at `https://<worker name>.<WORKERS_DEV_SUBDOMAIN>.workers.dev` (`document-jobs`, with
   the stage suffix `named()` adds).
3. Call it a few times, and again after the container has slept (the probe sets `sleepAfter` to 30 s, so wait a minute):

    ```bash
    curl -sS -H "x-internal-secret: $DOCUMENT_JOBS_SECRET" https://<worker>.<subdomain>.workers.dev/placement
    # {"country":"DE","location":"fra","region":"WEUR","durableObjectId":"..."}
    ```

4. Expect `country` to be an EU member state (ISO alpha-2: AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK
   SI ES SE). `country` decides, not `region`: WEUR can include places outside the EU, such as London or Zurich. A `country` outside
   the list, or a `null` placement on a deployed container, means the pin did not take: keep the feature off and report it. A 502 means
   the probe failed (the detail is in the Worker's logs).
5. Unset `DOCUMENT_JOBS_PROBE` and run Deploy again: the workers.dev URL is removed.
6. **Only then, for production:** the owner sets the repository or environment variable `DOCUMENT_JOBS_EU_VERIFIED=true` for the production environment, beside `DOCUMENT_JOBS_ENABLED=true`. `alchemy.run.ts` refuses a production deploy with `DOCUMENT_JOBS_ENABLED` and without it, before anything of the Worker is declared, so a variable set at repository level by accident cannot give production the Worker, the backend's binding or the queue consumer. Staging needs only `DOCUMENT_JOBS_ENABLED`.

## Deploy

**Off by default.** `alchemy.run.ts` yields the Worker, the container and both queues only when `DOCUMENT_JOBS_ENABLED` is `true` (in `deploy.yml` and
`drift.yml`, from the repository or environment **variable** of that name). Unset, the deploy builds no image and creates nothing of it; a stage that had
it and has it turned off loses the resources. To turn it on, the owner sets:

- the CI **secret** `DOCUMENT_JOBS_SECRET` (a long random string; unset, the Worker refuses every call), and
- the **variable** `DOCUMENT_JOBS_ENABLED=true` for the environments that should have it (after "Location" is settled).

Enabled, `alchemy.run.ts` declares the Worker `document-jobs` with its container (`Cloudflare.Container("ExtractionJob", …)`:
`standard-1`, `maxInstances: 10`, context `services/document-parser`, `Dockerfile.ocr`), the R2 binding `FILES` to `BackendFiles`, the
queue producer `DOCUMENT_EXTRACTIONS` and the secret `INTERNAL_SECRET`. The deploy builds the image with Docker (a cold build is long) and pushes
it to Cloudflare's registry. `Dockerfile.ocr` is `Dockerfile` with `ARG OCR=1` as the default, because Alchemy passes no build arguments for a
Dockerfile it builds; `src/dockerfile.test.ts` fails when they differ in anything else.

## Test

```bash
pnpm test              # vitest, Node only: fakes for R2, the queue, the container and the clock
pnpm lint:types && pnpm exec eslint .
```

`src/runner.ts` holds the whole run behind a dependency interface; `src/extraction-job.ts` holds the two thin Durable Objects around it (`ExtractionJob`, `LocalExtractionJob`) and is not
loaded by the tests (it imports `cloudflare:workers`). Cover a change to the run in `src/runner.test.ts`.
