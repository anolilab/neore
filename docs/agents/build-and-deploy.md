# BUILD AND DEPLOY

Scoped notes, moved from the root `AGENTS.md`: what is non-obvious and still true here. Paths are
repo-relative. Project-wide rules stay in the root `AGENTS.md`.

## Build and deploy

- **Vite is 8.4.x, pinned in the `build` catalog.** Bump it with the Vite plugins that peer-depend on it, and run `pnpm lint` plus a web build.
- **Perf report:** `ROLLDOWN_REPORT=1 pnpm --filter @neore/web run build` writes Rolldown's report to `apps/web/node_modules/.rolldown/report/dist/{client,server}/` (start at `entry.md`). It stays out of `dist/` and off by default. On Rolldown 1.2 there is no `chunk-graph.json` and no no-op hook list.
- **Alchemy is 2.0 (beta), pinned EXACTLY** in the `iac` catalog. The beta ships about
  weekly and each release can move APIs; `minimumReleaseAge` also holds back the newest
  ones. Bump it deliberately, run `lint:types:deploy`, the five `deploy-*.test.ts`, then
  a `Deploy` workflow run with `dry_run` on `preview` before a real one. It is an
  Effect-based rewrite: `alchemy.run.ts` default-exports an `Alchemy.Stack`, and a
  resource's attributes (`worker.url`) are lazy `Output`s — compose them with
  `Output.map`, and never put one in a template literal (it prints `[object Object]`,
  which as a logical id collapses every id to one). `alchemy.run.ts` IS typechecked and
  linted (`pnpm lint:types:deploy`, `lint:eslint:deploy`, `tsconfig.deploy.json`), but
  running it is the deploy, so only the `dry_run` workflow input exercises it.
- **State lives in a Worker + Durable Object in the Cloudflare account**
  (`Cloudflare.state()`), bootstrapped by the first `alchemy deploy --yes` in CI. The CI token
  therefore needs Secrets Store access as well as Workers/R2/D1/Queues/Vectorize/KV. Local
  runs would use `.alchemy/`. `alchemy drift` (the `drift.yml` workflow) re-reads the cloud
  against that state. There is no `ALCHEMY_PASSWORD` any more.
- **`--adopt` is for the FIRST deploy of a name that already exists**, not a standing flag:
  it takes over any same-named resource. `deploy.yml` has an `adopt` input, off by default.
- **A prop that forces a REPLACE deletes a D1 database or R2 bucket outright** (alchemy
  2.0.0-beta.81). The replacement keeps the same name, so its reconcile finds the OLD resource
  by name and adopts its id instead of creating one; the cleanup then deletes that id. State
  ends up pointing at a deleted resource, the Workers' bindings with it, and the next plan
  calls it a no-op. That is how pinning `jurisdiction` (#496) emptied staging on 2026-11-04.
  Before changing a create-only prop (`jurisdiction`, a D1 `name`), read the plan for
  `replace` and rename the resource in the same change. To recover, run `deploy.yml` with
  `force`: every resource reconciles, finds nothing by id or name, and is created again.
- **Three tiers, three accounts.** `production` (the neore account), `staging` and `preview`
  (their own Cloudflare accounts, each with a GitHub environment holding its token and
  account id). The GitHub ENVIRONMENT picks the account and secrets; the Alchemy STAGE picks
  names and state. They differ only for a pull request preview: environment `preview`,
  stage `pr-<number>` (`preview.yml`, on the `preview` label, same-repo PRs, destroyed on
  close). `named()` suffixes everything with `-<stage>` except production, and the stage
  must stay the LAST part of a queue name: the backend binds `STAGE` and strips it in
  `queue()` (`backend/src/queue-stage.ts`), and the gateway's consumers tell a DLQ by
  `-dlq` in the name, not at its end.
- **Non-production stages live on workers.dev**, because the `neore.ai` zone is in the
  production account and a custom domain needs its zone in the Worker's account. The app
  bakes its URLs in at build time, so `deploy.yml` derives them BEFORE the build from the
  environment variable `WORKERS_DEV_SUBDOMAIN` (the account's workers.dev subdomain,
  registered once in the dashboard; names are global) and the Worker names:
  `https://<neore-chat|neore-backend|llm-gateway>-<stage>.<subdomain>.workers.dev`.
  `backend/deploy-env-bindings.test.ts` pins that the YAML and `alchemy.run.ts` agree.
  Unset, a non-production run falls back to the `VITE_*_URL` secrets.
- **Code blocks are highlighted by TanStack Highlight, not Shiki.** `@neore/ui/utils/code-highlighter`
  is a Streamdown `CodeHighlighterPlugin` (`name: "shiki"` is Streamdown's literal type, not a lie
  about the engine) over `@tanstack/highlight`: 39 languages in ~11 KB, where `@streamdown/code`
  pulled every Shiki grammar and theme (8 MiB of source in the server bundle, 133 language chunks
  in the client). A language it lacks (R, Scala, Haskell, Elixir, PowerShell, GraphQL, LaTeX, HCL,
  Zig, Julia, Objective-C...) renders as plain text, because `supportsLanguage` answers false and
  Streamdown skips highlighting. `EXTRA_ALIASES` maps `c`/`h` to the C++ grammar and `ini` to TOML.
  Streamdown reads a token's `color` as the light colour and `--shiki-dark` in its `htmlStyle` as the
  dark one, and `global.css` still has the matching `html.dark` rules; the plugin emits that shape. The
  Appearance theme NAMES are unchanged (so stored choices and `backend/lunora/auth/fields.ts` stay
  valid), and `code-highlight-themes.ts` holds a palette per name: five come from TanStack, the other
  eight are approximated from each theme's main colours. A theme name added to `code-themes.ts` needs
  a palette there, or it falls back to GitHub. Streamdown's own default pair is
  `["poimandres", "min-light"]` in `use-streamdown-appearance.ts`, a dark theme in the LIGHT slot;
  that predates the swap and was kept as is. `fumadocs` still bundles Shiki for the docs pages.
  A grammar cannot be interrupted, and its time grows with the square or the cube of some text and
  doubles with every JSX tag that does not close, so `code-highlighter` cuts a block at the first
  line that breaks a limit (`TOKENIZER_LIMITS`, shared with the diff path; the rest stays plain) and
  hands the JSX grammars only the text before the third tag it cannot show closing
  (`jsx-safe-length.ts`, run on the exact text each grammar receives, a Markdown fence included),
  where the TypeScript grammar reads on. After a bump of `@tanstack/highlight` or a new grammar,
  time repeated openers (`<Row icon={`, `/*`, `[`) per language at 24,000 characters.
- **Cloudflare Access in front of staging and preview is opt-in** (`ACCESS_ENABLED=true`, an
  environment variable). It gates the web Worker only, to the `ADMIN` addresses: the browser
  calls the backend and gateway cross-origin, where the web hostname's Access login does not
  apply. It needs a Zero Trust organisation in the account and the token's account-scoped
  `Access: Apps and Policies Write` and `Access: Organizations, Identity Providers, and Groups
Write`; without them the deploy fails, hence the switch.
- **The web Worker is near Cloudflare's 64 MiB module cap, so it uploads without its browser-only
  chunks.** The SSR output is one chunk per `import()` target: ~3,300 chunks, ~68 MiB of JS,
  and the spreadsheet editor alone is 12 MiB. `WEB_CLIENT_ONLY_CHUNKS` in
  `scripts/worker-bundle.ts` names the ones only a click or effect loads (univer, elk, xlsx,
  jspdf, pptxgen, video-trim-encode); `WEB_UPLOAD_RULES` leaves them out (~52 MiB uploaded) and
  `scripts/check-web-size.ts` fails the deploy before the upload when the total passes 60 MiB.
  Excluding a chunk the server DOES import makes that lazy boundary fail on the server, and
  React renders it on the client instead; a new heavy lazy chunk goes in the list, not in the
  cap. Cloudflare's error names no file, only "exceeded the uncompressed size limit", and
  every Worker that depends on the website fails with the same message.
- **Held back on purpose**, each with a
  comment in `pnpm-workspace.yaml`: `typescript` 6.0.3 (packem's dts build cannot import TS 7) and
  `@vercel/og` 1.0.1 (1.0.2 and 1.0.3 break `generate-og.mjs` with "Dynamic require of fs").
  `alchemy` stays at beta.81 until a newer beta is a day old and a deploy has passed on it. The source of truth for Lunora versions is the
  catalog in `pnpm-workspace.yaml`, aligned to the cluster the meta-packages pin rather than the
  newest tags. The branded packages (`client`, `workflow`, `auth`) must resolve to one version
  each; a non-branded package may keep two copies when the meta-packages pin different versions,
  and that is not overridden.
  A meta-package release lags the package it pins by one release wave
  (`lunorash` 389 still pinned the `observability` that had the `ctx.db` facade bug when that was
  fixed), so wait until `npm view lunorash@alpha dependencies` shows the fixed version before
  bumping, rather than overriding.
- **Source maps go to PostHog and are deleted before the deploy.** `vite build` writes a `.map`
  per chunk (`sourcemap: "hidden"`); `dist/client` alone had 2,700 of them (~118 MiB, two thirds
  of the static-asset upload, all publicly served). `deploy.yml`'s "Build the web app, ship its
  source maps" step runs `scripts/upload-web-sourcemaps.sh`, which runs `posthog-cli sourcemap process` on `dist/client` (it injects a `//# chunkId=`
  comment into each chunk, which is how PostHog finds the map), then deletes every `.map`
  under `dist/`. One build produces both, so they cannot disagree; **never rebuild between
  upload and deploy**. Client only: a Worker stack trace has no chunk to look up, and the
  server maps are not uploaded by the rules anyway. The CLI is a pinned GitHub release with
  its SHA-256 (the npm package runs an unverified download script). Needs the environment
  secrets `POSTHOG_CLI_API_KEY` (a personal key with error-tracking write and organization
  read) and `VITE_POSTHOG_HOST`, and the variable `POSTHOG_PROJECT_ID`. The CLI wants the APP
  host, so the script derives `eu.posthog.com` from the ingestion host `eu.i.posthog.com`; the
  GDPR person-delete does the same (`gdpr/posthog-host.ts`). Without the key and project id
  the maps are deleted un-uploaded; a failed upload only warns. There are three different
  keys: the public project key (`VITE_POSTHOG_API_KEY`, events), the CI key above, and
  `POSTHOG_PERSONAL_API_KEY` (a runtime key bound to the Workers: local feature-flag
  evaluation and the GDPR person-delete, both OFF while it is unset). It needs the person
  write scope AND `project:read`: the delete answers 404 for an unknown person and for a wrong
  project id alike, so a 404 is believed only after reading the project, and a 401/403 there fails the
  step with a "lacks the project:read scope" error in the log. Keep them separate.
- **A Worker cannot fetch another Worker of the same account on `workers.dev` unless it sets
  `global_fetch_strictly_public`.** The runtime answers with a **404** ("error code: 1042") in a few
  milliseconds, which looks like a missing route. Every non-production stage lives on workers.dev,
  and the web app (auth proxy `/api/auth/*`, server-side calls) and the gateway (its calls back to the
  backend) reach the backend by its public URL, so both carry the flag in `alchemy.run.ts`. A new Worker
  that calls another by URL needs it too; a service binding does not.
- **`deploy.yml` ends with a smoke test of the new deployment** (backend status, health, an RPC that
  reads a `.global()` table, the gateway, the web app), because Alchemy reports success while the app
  can still be dead: the first staging deploys passed with every backend request failing. A failure
  outside production also replays the RPC while tailing the Worker's logs; production's logs are never
  printed (the run log of this repository is public). `backend/deploy-smoke.test.ts` pins it.
- **After the smoke test, `deploy.yml` runs the backend's data migrations** (`defineMigration` in
  `backend/lunora/migrations.ts`), every declared one in declaration order, through
  `scripts/run-data-migrations.ts` (`lunora migrate up <id> --prod --yes`, which takes one id). A new
  backfill needs no workflow edit: declare it after any migration it depends on, in that file (the
  runner reads no other), with a quoted string literal `id` and `table` (Lunora's codegen reads no constant or template): any other fails the step. `up` is idempotent and resumable: a shard that completed a migration
  answers at once, so a deploy only pays one fan-out per migration. The admin token reaches the CLI only as `LUNORA_ADMIN_TOKEN` in the step's environment;
  the log shows ids and counts only, and production no error detail. A failed or unfinished
  migration fails the job. `backend/deploy-migrations.test.ts` pins it.
- **`one-payment-customer-per-reference` verifies, it does not merge.** The payment tables live on the root shard (not `.global()`), so the runner
  reaches `payment_customers`. The migration fails the step, with a message that names no customer or reference, when a row shares its
  `(provider, referenceId)` with another; the shard has then kept its old index and refuses requests, and the step can be run again once one row of
  each pair is removed. The query is `SELECT json_extract(__doc__, '$.provider'), json_extract(__doc__, '$.referenceId'), COUNT(*) FROM payment_customers GROUP BY 1, 2 HAVING COUNT(*) > 1`
  on the root shard. The provider's customer decides which row stays: a row is never removed by a script.
- **Typed words on stored messages take two migrations, in order.** `backfill-message-typed-text` fills `typedText` on
  user rows saved before the column; `clear-app-written-typed-text` then clears it on prompts the app wrote (tasks,
  triggers, evals, sub-agent, worker and host-worker briefs, goal rounds, pull request wakes and openers, the host guide)
  and marks their text parts `appWrittenTextPart`, as new writes save them. Until both have run on a shard, the composer's prompt search there may list such a
  prompt as the person's. Both are paged (32 rows a batch), resumable and idempotent; `deploy-migrations.test.ts` pins
  the order.
- **A `defineMigration` never reaches a `.global()` table.** It runs in each shard's Durable Object, so on a D1 table
  it fails on the root shard (staging: `shard "__root__" returned 500`) and stops every migration after it. The runner
  refuses one, reading the shard modes from `backend/lunora/.lunora-schema.json`, and a test fails first. Backfill a
  D1 table through an internal mutation behind an admin route the same step calls: `user.emailCanonical` is filled by
  `POST /admin/backfill-email-canonical` (`backend/lunora/auth/email-canonical-backfill.ts`), before the shard
  migrations; each runs whether the other fails, and either failing fails the job. `.global()` writes are not
  transactional, so the runner first checks EVERY account and writes nothing until no address is shared. The server
  keeps the check: its first call opens a record (an `idempotencyClaims` row on the root shard, outside D1's budget,
  keyed by a token the server makes) with the check's start and the next cursor; beside it, under the same token and
  acquisition, a claim with a digest of every folded address read and one claim per unfilled id, so a fill reads the
  small record and its one id's claim, never the whole scan; each later call names the token and goes on from the record's cursor, and an address two rows fold
  to, in one call or across calls, drops the record and answers 409. A row's key is the fold of its `email` as it is
  now, never its stored `emailCanonical` (a stored value is the fill's holder check's). Pages are 500 rows: Lunora fetches `limit + 1` rows to tell a last page,
  and a D1 statement answers at most 1,000. Only then the fill: one id per call, under the token of a COMPLETED
  check and only among its ids, with the start time from the record (a body with `checkedAt` or `cursor` is refused,
  and a record whose start lies ahead of the clock too); a row is filled only while it is unchanged since a minute
  before the check began; rows changed since wait for another round (up to 3), which starts with a new check. One id
  per call because `patchIf` makes up to 16 rounds of a read and a guarded write with no lower cap: worst case 36 of
  the 50 statements (`EMAIL_CANONICAL_FILL_WORST`). Two accounts whose addresses fold to one stop it with a count
  (409), with neither filled: merge or rename one. Three answers in a row that move nothing fail it; a fill whose row
  changed is not one, nor a check answer marked `superseded`. Two continuations under one token can run side by side
  (a retried request), and `.global()` writes span no transaction, so a continuation moves the record on only by one
  conditional write from the exact record it read (`swapClaimResult`); its digests go under a fresh generation key that
  only the record it wrote names. The call that loses the write answers `superseded: true` and no ids, and the runner
  goes on from the saved cursor. A run makes at most 5,000 calls (inside the step's 30 minutes at the route's 3,000 per 15 minutes); one that stops
  there fails the step, and the next deploy goes on. The log prints counts only, never a token or an id; a refused call prints its code, and outside production its
  message with URLs replaced.
- **Staging proof of the memory scope filter** (`backend/lunora/memory/vector-scope-check.ts`). Before a memory search filters
  `memory_scope: { $in: [...] }`, staging must show that one user's key walk finishes and that a filtered query returns hits.
  `POST /admin/memory-vector-scope-check` runs the user's walk to its end (at most 200 steps), counts the memories whose vector
  still lacks the key (`keyless`), writes a probe vector alone, with no memory row and a fixed vector (no model call), queries through the filter (up to
  6 tries, 2 s apart) and removes the probe in a `finally`. It answers 404 unless `ENVIRONMENT` is `preview` or `development`,
  so never in production. The staging call:

    ```bash
    curl -fsS -X POST "$BACKEND_PUBLIC_ORIGIN/admin/memory-vector-scope-check" \
         -H "Authorization: Bearer $LUNORA_ADMIN_TOKEN" \
         -H "Content-Type: application/json" \
         -d '{"email":"<the address of a staging account with memories>"}'
    ```

    The route answers 200 with `passed: true` only for a pass, and 422 with `passed: false` otherwise, so `curl -f` fails
    on a failed check; the body says which part failed. **Pass:** `done` and `counted` true, `keyless` 0, `memoryVectors` above 0, `probeFound`, `otherScopeExcluded`,
    `backfilledFound` and `probeRemoved` true. Two probe vectors share one fixed vector (no memory row, so no chat ever sees
    them): one of the account's own scope, one of a bot id no bot has. `probeFound` is the own probe through the own filter;
    `otherScopeExcluded` is the other probe, indexed (it comes back through its own key), left out of the own filter, so a
    filter the index ignores fails. `backfilledFound` is one of the account's walked vectors back through a filter on its own
    key (`null` with none keyed): the backfill reached the index, not only the rows. `done: false` is a walk that 200 steps
    did not finish (call again: it resumes); `counted: false` is an account past 6,400 memories, more than one check reads.
    `keyless` above 0 is a vector the walk cannot key. `probeRemoved: false` is a probe it could not remove. A `probeFound` or
    `otherScopeExcluded` false after 6 tries means the `memory_scope` index is missing or ignored, or an upsert lagged or
    failed. The body names the account by `email` or `userId`; one no account has answers 404 `USER_NOT_FOUND`, an account
    being erased 409. The e2e seed account (`e2e-test@neore.test`) exists on staging only if someone signed it up with an
    invitation (`/e2e/invitations` answers 404 there), so the owner's own staging account is the usual choice.
- **A Worker that passes the size cap can still fail Cloudflare's startup check** ("Script startup
  exceeded CPU time limit", error 10021): the module-level code of the whole bundle may take 1 s of
  CPU, and it is checked at upload, so it first shows on a deploy. `cd backend && pnpm exec wrangler
check startup` profiles `lunora build`'s esbuild bundle, which is NOT what deploys (Alchemy bundles
  with rolldown); to profile the real one, take the `worker-bundles-<stage>` artifact that
  `deploy.yml` keeps (also when the deploy fails) and run `pnpm exec tsx
scripts/profile-worker-startup.ts <dir> <main>`. Local profiles swing ~100 ms (mostly GC): take
  the best of several.
  The generated app already loads `@lunora/auth` on the first event (`_generated/authModule.ts`),
  not at startup; an evaluation error there now 500s the first request instead of failing the
  upload. The OpenAPI/OpenRPC/architecture documents load only on Studio's admin routes (see
  "Studio's documents are static assets" below).
  Lazy function mode (`codegen.lazyFunctions`, see "Functions load lazily" in `backend/AGENTS.md`) also defers the
  queue registry, workflow and agent entrypoints (upstream measured -31 % on its synthetic app).
  The Creem SDK is loaded on first use in `src/server.ts`, not at startup, for the same reason.
- **`document-jobs` is off unless the variable `DOCUMENT_JOBS_ENABLED` is `true`** (`services/document-jobs`, plan 041; read by
  `deploy.yml` and `drift.yml`). Off, `alchemy.run.ts` yields none of its resources: no image is built and nothing is created. On, the
  deploy builds `services/document-parser/Dockerfile.ocr` (Rust and Tesseract from source) with the runner's Docker and pushes it to
  Cloudflare's registry (the build hash honours `.dockerignore`; Alchemy passes no build arguments for a Dockerfile it builds, so the OCR
  default lives in that file and a test keeps it equal to `Dockerfile`). A cold build is the slowest step of the job, and a failed build
  or push fails the deploy. It also needs the CI secret `DOCUMENT_JOBS_SECRET` (unset with the switch on, `alchemy.run.ts` refuses to deploy; the backend sends it as
  `x-internal-secret`) and a Cloudflare API token with Containers access. On, the backend gets the `SERVICE_DOCUMENT_JOBS` and
  `QUEUE_DOCUMENT_EXTRACTIONS` bindings and the `document-extractions` consumer; off, it has neither and reads every document with the Worker parser. Even
  then a document goes to the jobs only for a person with the PostHog flag `documentParserJobs`. The container is pinned to the EU in `alchemy.run.ts`; do not turn it on for production before the staging check passes (the service README, "Location"): a production deploy with `DOCUMENT_JOBS_ENABLED` also needs `DOCUMENT_JOBS_EU_VERIFIED=true` or `alchemy.run.ts` stops. `DOCUMENT_JOBS_PROBE=true` (with the switch above) gives the Worker a workers.dev URL for that check: set it on staging only, and unset it afterwards.
- **Known gap: the three dead-letter queues' 14-day retention is not set.** `Queues.Queue`
  takes only a name, so they keep Cloudflare's default (4 days). Raise it with the Cloudflare
  API/CLI until Alchemy exposes it (alchemy-run/alchemy#2226).
- **`backend/lunora-bindings.json` is a BUILD artifact.** Only
  `pnpm --filter @neore/backend run build` should write it (via
  `--emit-bindings`), and `alchemy.run.ts` reads it to derive the backend's
  Durable Objects, Workflows and crons — so a DO, Workflow or cron added to
  `schema.ts` reaches the deploy **only via a build**. Wiring `--emit-bindings`
  into the `dev` script is a trap: the dev manifest carries the **dev origin**,
  so it would overwrite the deploy input with localhost values.
  `backend/deploy-bindings.test.ts` guards the contract.
- **Studio's documents are static assets of the backend, behind `ASSETS`** (anolilab/lunora#1499,
  #494). From that Lunora release, `lunora codegen` writes the architecture manifest and the
  OpenAPI and OpenRPC specs to `backend/.lunora/studio-assets/_lunora/studio/<name>.json`
  (git-ignored with `.lunora/`) instead of into the bundle, and the generated app reads them
  through an `ASSETS` binding on Studio's admin routes, after the admin-token check.
  `lunora deploy` gets the binding from the `assets` block reconcile writes into
  `wrangler.jsonc`; Alchemy ignores that file, so `backendStudioAssets` in
  `scripts/worker-bundle.ts` gives the `neore-backend` Worker `assets: { directory,
  runWorkerFirst: true }` (Alchemy names the binding `ASSETS` itself). `runWorkerFirst` must
  stay `true`, never a path list: otherwise the asset layer answers `/_lunora/studio/*` before
  the Worker, and the documents, which describe the whole app, are public. The binding exists
  only when the generated `app.ts` calls `loadStudioDocument` (a directory left from an earlier codegen is
  not bound), and the deploy fails when one of the documents it reads is not on disk, because Studio would
  otherwise show empty documents with no error. `deploy.yml`'s codegen step writes the
  directory; `backend/deploy-bundle.test.ts` pins all three cases.
- **Cloudflare enforces the UNCOMPRESSED Worker size: 64 MiB.** There is
  no gzip limit (the old 3 MB Free / 10 MB Paid gzip caps
  are gone), so a gzip figure a build prints is informational. `"minify": true`
  in `backend/wrangler.jsonc` stays — it is what kept the backend under the old
  gzip cap, and smaller still starts faster. Minify drops esbuild's `keepNames`,
  but the classes `wrangler.jsonc` binds by `class_name` still export under
  their exact names — only internal identifiers mangle. The largest Worker is
  the Rust document-parser at 20.0 MiB (xberg 1.5.5, measured 2026-12-11; it was 14.4 MiB on xberg 1.3.10).
- **What deploys is NOT `lunora build`'s bundle.** Alchemy bundles every Worker
  itself (rolldown) from its `main`, ignores `wrangler.jsonc`, and defaults to an
  unminified build (React's development builds). The deploy's options live in `scripts/worker-bundle.ts` (minify,
  `keepNames`, an English-only zod-locales rolldown plugin, `NODE_ENV=production` for the
  backend) and `backend/deploy-bundle.test.ts` pins that every bundled Worker passes them.
  The web app and the Rust parser are NOT bundled by Alchemy (`bundle: false`): they are
  built ahead and uploaded as built. The real bundle lands in
  `.alchemy/bundles/<stack>-<stage>-<id>` after a run — measure the backend there.
- **A barrel import can defeat tree-shaking even when every package says
  `sideEffects: false`.** When a dependency
  looks too big for what you use, check `backend/.lunora/build/bundle-meta.json`
  before assuming the bundler handled it.
- **`lunora build --api-spec none` DELETES the git-tracked
  `lunora/_generated/openapi.{ts,json}`.** It saves ~860 KiB raw, but run
  `pnpm codegen` afterwards or you commit their deletion by accident.
- **The backend reaches its services over SERVICE BINDINGS, not URLs.**
  document-parser, browser-renderer and nsfw-checker are private (`workersDev: false`
  in Alchemy, `workers_dev: false` in wrangler) with no auth of their own — the
  binding is the only way in. The gateway keeps its custom domain (browser
  `/v1/*`) and ONE shared secret, `LLM_GATEWAY_SIGNING_SECRET` ↔ gateway
  `SIGNING_SECRET`, for its calls back to the backend and the stream tokens.
  `embeddings` has no caller: private and unbound, and deployed with no
  `SIGNING_SECRET`, so its HMAC check fails closed. See
  "SERVICE BINDINGS" in `backend/AGENTS.md`; `deploy-env-bindings.test.ts` pins it.

## CI runners

- **The `main` ruleset requires four checks by name:** `Check Test Run`, `Check Lint`, `Semantic Pull Request` and `cla / CLA`.
  Renaming the job behind one, or giving its workflow a `paths:` filter, leaves the check missing and the pull request
  waiting forever; change the ruleset with it. Each of the four also runs on `merge_group`, or the merge queue waits for it.
- **A skipped job counts as passed, but a skipped caller of a reusable workflow reports under the caller's name only**
  (`cla`, not `cla / CLA`). That is why `cla.yml` writes the shared CLA job out, named `cla / CLA`, instead of calling it
  with an `if:` that skips members.
- **Pull request bots share one runner.** `pr-triage.yml` is the title check, the size and path labels and the AlloAllo
  welcome, in one job named `Semantic Pull Request`; only the title check fails it (the other steps may fail alone and time out after 2 minutes). CLA and Vouch skip organization
  members (the agents' pull requests come from the owner's account) and bots before a runner is asked for, using the
  event's `author_association`; so does the AlloAllo merge thanks.
- **Closing or merging a pull request cancels its runs** (`cache-clear.yml`): the queued and running ones of its
  head branch, started before the close, then force-cancels what is still going two minutes later. It leaves the
  runs the close starts (Preview's teardown) and every `deploy*`, `preview*` and `release*` run alone, and does
  nothing for a fork's pull request (its token is read-only). That job waits in the same queue as the runs it
  cancels, so when runners are scarce it comes hours late: **after `gh pr merge --admin`, run
  `.github/scripts/cancel-pr-runs.sh <number>`** (no runner needed; `--recent 20` sweeps the last closed ones,
  `DRY_RUN=1` only lists).
- **Path-filtered workflows are never required checks.** Zizmor runs on `.github/**`, dependency review on manifests,
  lockfiles and workflows, the bundle budget on what can reach the web client (and not in the merge queue), CodeQL on
  anything but docs, translations and images, plus nightly. A workflow-level `paths:` on a required check would leave
  the pull request waiting; filter inside the workflow with a job that always reports instead.
- **The desktop dictation matrix** (`dictation-desktop.yml`, six jobs, two on Windows) runs on pull requests that touch
  dictation or what it imports, on `desktop-v*` tags, by hand, and nightly when something the desktop uses changed since
  the last successful nightly run. A shell change elsewhere is caught by that nightly run. `desktop.yml` (packaging,
  signing) is unchanged and runs only on `desktop-v*` tags.
