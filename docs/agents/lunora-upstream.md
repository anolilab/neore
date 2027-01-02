# LUNORA: UPSTREAM ISSUES, ADVISORIES, DUPLICATE COPIES

Scoped notes, moved from the root `AGENTS.md`: what is non-obvious and still true here. Paths are
repo-relative. Project-wide rules stay in the root `AGENTS.md`.

## Upstream: what is open, and what must not be re-filed

**Every defect from the migration audit is fixed or declined** — that batch is closed out. What was filed since is in the
paragraphs below. Closed since: [#687](https://github.com/anolilab/lunora/issues/687) (cloud spend cap; only partly holds:
[#1093](https://github.com/anolilab/lunora/pull/1093) lists the unmeasured meters, 27 of 35 still have no readback;
non-blocking), [#1882](https://github.com/anolilab/lunora/issues/1882) (a namespaced `deleteByIds` silently skips ids it
cannot read yet, and the binding cannot list index ids; fixed in `@lunora/bindings@alpha.155`, a breaking change: see
[#1918](https://github.com/anolilab/lunora/pull/1918). `docs/agents/memory-scope-verify.md` was written against the old
behaviour), and [#1709](https://github.com/anolilab/lunora/issues/1709) (codegen 443: `where` on an optional column
rejects `null`; fixed in `@lunora/server@alpha.282`; `agent/files.ts` still filters with `{ isNull: true }`), and
[#1883](https://github.com/anolilab/lunora/issues/1883) (a read of a global marker is not a fence for a later shard write:
`recordStartSaved`, `backend/lunora/chat/start-claim.ts`, reads the account's `erasing` marker from `accountMoves` and
then writes the claim on the chat owner's shard and a route in a global table, two stores in two transactions. The erasure
sweeps saved send claims twice, with the grace the pins wait, which closes a send admitted before the marker; open is a
send whose read precedes the erasure and whose shard write commits after the second sweep. A transaction across the global
table and an owner shard, or a fence the shard write can check itself, would close it. Closed upstream with documentation
only, [#1917](https://github.com/anolilab/lunora/pull/1917)). Closed upstream and no longer held:
[#1666](https://github.com/anolilab/lunora/issues/1666), [#1667](https://github.com/anolilab/lunora/issues/1667),
[#1668](https://github.com/anolilab/lunora/issues/1668), [#1702](https://github.com/anolilab/lunora/issues/1702)
(`LunoraPayment` drops `adapter`, `scoped()` replaces it), [#1703](https://github.com/anolilab/lunora/issues/1703)
(advisor false positives, `advisor.accept`), [#1705](https://github.com/anolilab/lunora/issues/1705) (live provider status
read, in alpha.279). Fixed upstream, with a choice here still in force:
[#1037](https://github.com/anolilab/lunora/issues/1037) (`lunoraTest` now takes `queues` / `notify`;
`notifications/push.test.ts` still splices one shared facade, since `lunora/notify.ts` makes a fresh memory store per
ctx), [#1053](https://github.com/anolilab/lunora/issues/1053) (`stateScope` exists, but `lib/upload-route.ts` builds per
request anyway), [#796](https://github.com/anolilab/lunora/issues/796) (reconnect resubscribes are paced, but first-paint
seeds are not, so `MAX_CONCURRENT_SEEDS` stays) and [#822](https://github.com/anolilab/lunora/issues/822) (`rls()` dropped
the SQL LIMIT on the legacy builder; fixed in `@lunora/server@alpha.145`. The ORM-facade reads and
`agent/admitted-thread-db.ts` stay, as ordinary code, not as a workaround).

**A live query about one chat sleeps when another chat is written** (`@lunora/shard-engine@alpha.278` and later, with
`@lunora/server@alpha.345`: [#2397](https://github.com/anolilab/lunora/pull/2397),
[#2403](https://github.com/anolilab/lunora/pull/2403)). A guarded read of one row is a dependency on that row, not on the
table. `chat/live-query-footprint.test.ts` pins it for the queries of a chat's mode, pinned goal, relationship, temporary
status and pane state, with the engine's own `createReadFootprint` and `writeTouchesMemo`. A new live query about one chat
joins it. The engine packages `@lunora/do` and `@lunora/shard-engine` are not in the `lunora` catalog but `lunorash` pulls
them in by range, and pnpm keeps the locked copy: after a bump run
`pnpm update -r --depth Infinity @lunora/do @lunora/runtime @lunora/observability @lunora/shard-engine`, then
`pnpm why @lunora/shard-engine` must show one version (backend lists it as a dev dependency so the test can import it).

**`@lunora/payment` is on alpha.295, one customer for each reference** ([#2354](https://github.com/anolilab/lunora/pull/2354) in alpha.294;
293 adds an optional `affiliateCode` to a checkout, which only Creem takes and we send none; 295 removes unused code and changes nothing we
call). `payment_customers.by_reference` is unique on `(provider, referenceId)`. A webhook event is claimed as processing, completed or
released: a claim a crashed handler left is taken over after five minutes, and a delivery that meets a live claim is answered `503`
with `reason: "processing"` (`processCreemWebhook` returns before its tier write, and `webhookResponse` passes the status on). Each
subscription and session row records the event ids applied to it, and a write to one is guarded by its revision. The new columns are
optional. The payment tables have shard mode `root`, not `.global()`, so `defineMigration` reaches them; the drift gate blocks the
unique index until a migration over the table exists. A transform can only rewrite its own row and the gate accepts a migration whose `up`
reads and decides, so `one-payment-customer-per-reference` (`migrations.ts`) verifies: it stops the run on a row whose pair another row
shares and rewrites nothing, because the rows cannot say which customer is the provider's. A shard that holds such a pair keeps the old
index, refuses requests with `UNIQUE_INDEX_DUPLICATES` and logs the pair's table and index (`migrations.payment-customers.test.ts`
pins it); remove all but one row of the pair and the next request builds the index. `seedCustomer` no longer drops duplicate rows: it
finds the one row of its reference. `billing/payment-store.test.ts` runs the store over the engine's own SQLite and our schema, so the index, the claims
and the checkout's find-or-create are real; run it after a bump of the package.

**Filed 2026-12-25 from an audit of how we use Lunora ([#2278](https://github.com/anolilab/lunora/issues/2278) to
[#2290](https://github.com/anolilab/lunora/issues/2290)).** All are fixed in what is installed now (server alpha.345, codegen
alpha.527, cli alpha.584, runtime alpha.351, testing alpha.364, ratelimit alpha.206); none of the workarounds below is
removed yet. What it lets us drop or change:

- `rls()` ranges on a second index field: fixed since `@lunora/shard-engine@alpha.255`, which we have. The per-thread readers
  (`admittedThreadDb`, `admittedThreadMessages`) stay as ordinary code.
- #2278: more than 50 parallel writes to a table with a trigger. The "one at a time" rule for `AUDIT_TABLES` (`backend/AGENTS.md`)
  then only concerns the statement budget.
- #2279: an optional key or a wider union inside an object no longer needs a no-op `defineMigration`.
- #2280, #2286: `ctx.scheduler.cancel` and `ctx.queues` sends in a mutation wait for the commit. `enqueueJob` does not go through
  `ctx.queues`, so `enqueueJobAfterCommit` stays until it does.
- #2281: a failed `resolveIdentity` answers `IDENTITY_UNAVAILABLE`, which clients retry; we answer `SHARD_UNAVAILABLE` for it today.
- #2283: `AuthAdmin.removeUser` leaves a refused user untouched.
- #2284: `defineMigration` runs on a `.global()` table, so a D1 backfill no longer needs an admin route.
- #2287: `lunoraTest` resolves generated references through `functions`, which `backend/test/registered-api.ts` does by mocking.
- #2288: `shardForCaller` picks the shard of a call that names none, which `withCallerShard` does by rewriting requests.
- #2289: `lunora verify --check-baseline` replaces `check:schema-baseline`. #2290: `RateLimiter.refund` replaces the hand-written refund.

**Fixed ([#2143](https://github.com/anolilab/lunora/issues/2143)): a failed vector upsert is retried.** Each write to a
vectorized table records the sync it owes in the same step as the row; the shard's alarm retries what is left, from 30
seconds up to 4 hours apart, and parks the row after 8 tries. Studio's Vectors tab lists the parked rows and can retry
them. A vector written with `ctx.vectors.upsert` still gets one attempt.

**Fixed ([#2144](https://github.com/anolilab/lunora/issues/2144)): a subscription reports every server answer.**
`client.subscribe` takes `onAnswered({ ok })`, which also fires when a reconnect only resumes. The mobile project screen
keeps its direct read (`useProjectConfirm`, `apps/mobile/src/projects/use-projects.ts`): the write controls also wait
after a network change that never dropped the socket, where no answer comes, and that read is what turns them back on.

**Fixed ([#2411](https://github.com/anolilab/lunora/pull/2411), `@lunora/client@alpha.361`): a public `client.wake()`.** A socket
waiting for its next attempt reconnects at once; one that looks open is sent a ping and replaced, resuming from its last cursor,
if no frame comes within `wakeProbeTimeoutMs` (5 s). The client listens to `document` only, so it does nothing by itself in
React Native, and on a desktop wake that fires no browser event. Callers: the desktop's wake event
(`packages/client-runtime/src/wake-check.ts`) and the phone's return to the front and network change
(`apps/mobile/src/offline/offline-provider.tsx`). The browser's own `online` probes, but its `visibilitychange` only cuts short a
reconnect delay: a plain web tab that becomes visible again with a dead open socket is still left to the heartbeat.

**Fixed ([#2145](https://github.com/anolilab/lunora/issues/2145)): the identity store can be seeded from SSR** with
`<LunoraProvider initialAuth>`. `apps/web/src/features/auth/components/optimistic-auth-gate.tsx` stays: a seed needs the
user, which our SSR does not load, and it makes `useAuth` read as signed in before the server has confirmed it, which
`AuthRecovery` (`__root.tsx`) takes as confirmed. The gate also covers a start where the server could not read the session.

**Fixed upstream ([#1628](https://github.com/anolilab/lunora/issues/1628)): `.global()` writes and live queries.** Every
`.global()` write re-runs the subscriptions on the writer's own shard since `@lunora/shard-engine@alpha.201`, and other
shards' by a changelog poll since `@lunora/sql-store@alpha.241` / `@lunora/do@alpha.292`; the latter needs `.cdc()` (the
backend does not call it) and regenerated codegen. So a `.global()` row that another shard writes still reaches no
subscription here, and its readers refetch instead: the entries in `NEVER_LIVE` (`apps/web/src/lib/lunora/crpc.tsx`) and
`features/chat/follows/use-thread-follow.ts`.

**Fixed ([#2146](https://github.com/anolilab/lunora/issues/2146)): a `.global()` `patchIf` can be held to a query
budget.** A conditional patch reads the row (`SELECT … CASE WHEN <where>`), then writes
it under the version it read; when the write misses and the next read still matches `where`, it goes round again, up to 16
times, then throws `occ`. `maxAttempts` now caps the rounds and the result reports `attempts`;
the grant paths do not use either yet. A round only repeats after a commit that left `where` true: the grant paths (`agent/grant-revision.ts`) condition every write on `revision`, and every writer but a
merge's own `userId`/`ownerId` move changes it, so a race costs one read more and then misses. `GRANT_PAGE_STATEMENTS`
keeps 18 of the 50 for that. A burst of commits that keep `revision` to one row can still pass the limit; the invocation
then fails, and the merge job's redelivery continues the page. Passing `maxAttempts` would
only make that invocation fail a few reads earlier, so they leave it out.

**Fixed ([#2147](https://github.com/anolilab/lunora/issues/2147)): a post-commit schedule handoff no longer fails the
committed write's caller.** The shard logs it, keeps the job in the outbox and retries. Only a refusal that no retry can
change (a duplicate or invalid schedule id, invalid input) still throws, with `committed: true` on the error: the write is
durable, so never repeat the call.

**Fixed ([#2148](https://github.com/anolilab/lunora/issues/2148)): removing a field without a whole-row replace.**
`patch`/`patchIf` still refuse `undefined`, but `null` on a `v.optional` column that does not accept `null` removes the
field, on sharded and `.global()` tables alike. `lib/patch.ts#patchRow` removes with it, and replaces the row only for a
column that accepts `null` (`db.unsetOnNullFields` names the others). `projects.runnerDeviceId` and friends still become
`""` on an organization move (`agent/projects.ts#updateProject`), as `organizationId` does: stored rows hold it already.

**Also fixed upstream**, with what is still in force here:

- [#2149](https://github.com/anolilab/lunora/issues/2149): `ai` is a peer dependency now, so the lockfile holds one copy.
- [#2150](https://github.com/anolilab/lunora/issues/2150): `.scheduler({ instanceName })` gives each shard a scheduler, chosen
  by the shard that SCHEDULES a job. `lib/shard-scheduler.ts` stays: it chooses by the shard the job runs on, so the jobs the
  root cron fans out do not share one lane, and it gives an HTTP action's jobs their user's shard, which Lunora does not.
- [#2151](https://github.com/anolilab/lunora/issues/2151): `lunora run <fn> --internal` runs an internal function with the root
  admin token (`docs/agents/backend-auth.md`).
- [#2152](https://github.com/anolilab/lunora/issues/2152): the old reader on a `.global()` table is a type error.
- [#2153](https://github.com/anolilab/lunora/issues/2153): `searchTerms` and `MAX_SEARCH_TERMS` are exported and read our
  queries. A document's terms, with repeats and offsets, still come from `lib/search-tokens.ts` and
  `chat/lib/search-terms.ts`; their tests compare them with `searchTerms`.
- [#2154](https://github.com/anolilab/lunora/issues/2154): `lunoraTest` keeps rows per shard and shares `.global()` tables.

[#929](https://github.com/anolilab/lunora/issues/929) shipped as `rpc: false`, which both named entrypoints use
(`backend/lunora.config.ts`). [#930](https://github.com/anolilab/lunora/issues/930) (`ctx.services` in the test harness) is
closed; its workaround has not been re-checked. [#964](https://github.com/anolilab/lunora/issues/964) (the `cf` CLI and its config) is open, and is why
`@cloudflare/vite-plugin` stays on 1.x (`pnpm-workspace.yaml`).

Moving queue, mail, push and uploads onto Lunora (2026-10) filed and saw fixed,
workarounds retired with `@lunora/cli@alpha.365`:
[#1036](https://github.com/anolilab/lunora/issues/1036) (a `-preview` queue routed
to no handler — now aliased by the `env.preview` producers in `wrangler.jsonc`;
`Queues` is keyed by name; `maxConcurrency` exists but stays in
`lib/job-queue-config.ts` while `alchemy.run.ts` reads it there).
The same window shipped [#1030](https://github.com/anolilab/lunora/pull/1030):
`api.*` / `internal.*` nest by folder (`internal.lib.job_once.runJobOnce`), and
`internal` is imported from `_generated/internal`.

**A codegen regression can hide behind exit 0.** #810 turned 138 outputs into
`unknown` while codegen exited 0 and no advisory fired; only consumers'
`lint:types` showed it. After a codegen bump, compare
`cat backend/lunora/_generated/{api,internal}.ts | grep -c "unknown>"` with the
previous count. The count moves when procedures are added: it was 36 when the bots export
collector joined (its `v.array(v.any())` is kept on purpose so a new bot column cannot fail the
export), and 40 on main and on codegen 396 (2026-11-03: 10 in `api.ts`, 30 in `internal.ts`). A
rise is a regression only if a procedure that was typed is now `unknown`, so compare the
procedure names, not the number. Run codegen twice
after a change that renames references: inference reads the source, and a
reference codegen cannot resolve yet types its caller's output `unknown`. When probing
generated output, run `tsc` per project: `vis run lint:types` re-runs the
backend's `codegen` target first and silently overwrites any `_generated/`
you are testing. **Build the packages first in a fresh checkout or worktree**
(`pnpm build:packages`): `packages/*/dist` is git-ignored, and without it a
return type imported from `@neore/service-sdk` degrades to `unknown` with codegen still exiting 0.

**Workflows are wrangler `exports`, keyed by class name** (since
`@lunora/workflow@alpha.69` / codegen alpha.240): the runtime finds one as
`env[ClassName] ?? ctx.exports[ClassName]`, so `wrangler.jsonc` declares
`exports.<Class>WorkflowWorkflow = { type: "workflow", name }` (no
`workflows[]`), and the build manifest's workflow `binding` IS the class name,
which is what `alchemy.run.ts` binds. `deploy-bindings.test.ts` pins both.

**The shard registry is its own Durable Object.** `src/server.ts` declares
`.shardRegistry((env) => env.SHARD_REGISTRY)` and exports `ShardRegistryDO`
(from `_generated/shardRegistry.ts`); wrangler.jsonc binds it and creates it
in migration `v2`, and the build manifest carries it, so `alchemy.run.ts`
binds it like `SHARD`. Declaring it does both halves: every shard registers its
key on its first write to a `.shardBy()` table, and the generated worker builds
the `queryCoordinator` over it — fan-outs (`admin/import`/`export`, cross-shard
`rank()`, reverse relations, backups) reach the shards it lists (30s cache).
A shard written before the registry was
bound is listed only after its next write (no data exists yet).

|                                                       |                                                                  |
| ----------------------------------------------------- | ---------------------------------------------------------------- |
| [#687](https://github.com/anolilab/lunora/issues/687) | Closed, only partly holds: 27 of 35 cloud meters are unmeasured. |
| [#1709](https://github.com/anolilab/lunora/issues/1709) | Fixed in server alpha.282: `where` on optional columns.          |
| [#360](https://github.com/anolilab/lunora/issues/360) | Pluggable queue drivers; feature request, closed as not planned. |

Check
`gh issue list --repo anolilab/lunora --author prisis --state open` rather than
trusting this table.

**[#651](https://github.com/anolilab/lunora/issues/651) closed as
works-as-intended, and the behaviour is permanent: `export const x = factory()`
is dropped from `api.ts`.** Following a call expression back to a builder chain
is unbounded, so resolution is out of scope and the DIAGNOSTIC is the fix
(`procedure_not_registered`, shipped in
[#676](https://github.com/anolilab/lunora/pull/676)). Write the builder chain
directly. Do not re-file.

These four were **declined** — constraints, not defects. Do not re-file:

| finding                          | why                                                                                                                                                 |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| nested index paths               | denormalise instead; reopen only if the count grows                                                                                                 |
| `databaseHooks` without `ctx.db` | better-auth's own shape, not Lunora's — the consequence is documented in `backend/lunora/auth/hooks.ts`                                             |
| `allowFullScan`                  | unnecessary: an unlimited `findMany` already returns every row (verified — 40 inserted, 40 read back, so `DEFAULT_LIMIT = 25` does not apply to it) |
| flattened API namespaces         | moot: `api.*` / `internal.*` nest by folder since `@lunora/codegen@alpha.275` (lunora#1030); dispatch keys stay flat                                |

**If you ever probe codegen for a dropped export, assert a control.** A
malformed probe produces exit 0 and an unchanged `api.ts` — byte-for-byte the
same signal as a real drop. A `direct` export in the same file must appear; if
it does not, the probe is broken, not codegen. The bare form
`query({ args, handler })` is not a valid probe either — the generated `query`
is a non-callable builder object, so that call is `any` even on a healthy
install. Use a builder chain.

## Reading advisories

The tree draws **0 ERROR (4 suppressed), 17 WARN, 100 INFO** (2026-11-21, codegen alpha.428), and every one
left is by design: the `user` counts (better-auth writes that table outside `ctx.db`, so an
aggregate counter would drift), `addTeamMember`'s captcha (an authenticated admin action), the
usage backfill's re-arm (its cursor is the `usageBackfill` row), internal `owner_field` inserts,
tables written by the vector API / better-auth / the payment component, ordered reads the
"redundant" indexes serve (and the schema-drift gate cannot drop an index while
`agent/vector/index.ts` and `lib/rls/scope.ts` pass index names as variables), and secrets and
tokens that must stay `crypto`-random. Advisories never fail codegen; test files
(`*.test.ts`, `__tests__/`, …) are not analysed. **Piping codegen's output truncates that list** at wildly
different points (one run printed 88 and looked like the whole set), so redirect
to a file and count there:

```bash
cd backend && ./node_modules/.bin/lunora codegen > /tmp/cg.log 2>&1
sed -i 's/\x1b\[[0-9;]*m//g' /tmp/cg.log
grep -oP "\[(ERROR|WARN|INFO)\] \K[a-z_]+(?= —)" /tmp/cg.log | sort | uniq -c | sort -rn
```

Conventions that keep new code clear of the advisor:

- **Every public procedure logs one `ctx.log.event`** on each success return, written in the
  procedure itself: one in a helper does not count.
- **Time comes from `ctx.now`**, never `Date.now()`, in a query or mutation. One that an ACTION calls with `ctx.runMutation` / `ctx.runQuery` gets its own `ctx.now`, read when the call begins; what a mutation calls shares that mutation's (`@lunora/codegen` alpha.528 or later, lunora #2412; `_generated/shard.ts` sets `now` in the composed mutation's context and in a composed query's). Before that the composed context was a copy of the action's, `now` included, so `ctx.now` was the start of the action, minutes old after a model call. `lib/shard-clock.guard.test.ts` reads the generated shard and the codegen that wrote it, so a downgrade fails a test. The `Date.now()` that stays in a query or mutation is one read AFTER slow work inside the same mutation (`enableThreadLock` after the passcode hash; the write leases of `chat/pins/functions.ts`), each with `// repo-rule-disable-next-line date-now-in-transaction -- <reason>`.
- **Plain ids come from `ctx.newId()`**; only a token or secret takes `crypto`.

`unbounded_string_arg` (now 26) is purely SYNTACTIC: it flags an
inline `v.string()` in `.input({...})` with no `.max`/`.check`/`.length` chained
on it, and a cap on a shared validator const does NOT count. Write
`v.string().max(MAX_LENGTH.<kind>)` inline (`lib/validators.ts`; the kinds, and
which fields must use `document`, are documented there). The caps bound input;
they were first added to keep the finding count under the TS2590 limit of
[#823](https://github.com/anolilab/lunora/issues/823), which is fixed, so the
count itself no longer matters. There is no switch to silence a whole
advisor rule (`lint: false` drops every finding, the ERROR gate included), but one finding at one site is
suppressed with `// lunora-advisor-exempt <rule_id> -- <reason>` on the line above it (lunora#1587); the codegen
gate (strict under `CI`) and the deploy preflight then skip it, and codegen lists it under "suppressed". Four are
(codegen 428): two plain helpers whose parameter is named `args` (`openHostSession`, `createAcpCall`: a helper
write the advisor cannot trace to a procedure is ERROR by design, lunora#954/#960, so do not file it), and two
public procedures whose owner or key is a column of a row the caller was checked against (`createPageInvite`,
`getChatFileImageUrl`). Wrapping a `ctx.db` read in a call hides the row's origin from
the advisor: in a procedure that stamps an owner from that row, narrow at the use instead (`duplicatePrompt`).

Three rules are worth knowing by name:

- **`procedure_type_check_unavailable`** — the one that matters most. It fires
  when codegen could not read the type of a single registered procedure, meaning
  the registration checks are **not running at all** and their silence proves
  nothing. Codegen resolves the `tsconfig.json` it finds walking up from
  `lunora/`, which need not be the one `tsc --noEmit` uses — so `tsc` passing is
  not evidence codegen could type-check. This tree draws 0; if one appears, fix
  it before trusting any "no findings" conclusion.
- **`procedure_not_registered`** — a factory-assigned export was dropped from
  `api.ts` (see #651 above). WARN, so the build still succeeds without it.
- **`procedure_arguments_unreadable`** — **0 now; keep it there.** Each one means
  a procedure generated `FunctionReference<…, {}, …>`: arguments nothing checks
  at the client boundary. `.input()` resolves an object literal or a `const`
  object literal it names; it does NOT resolve a call (`omit(fields, [...])`) or
  a destructuring rest (`const { userId: _, ...rest } = fields`). **The fix
  pattern is to declare the NARROW (input) set as the literal and spread it into
  the wider doc fields, never the reverse** — `vThreadCreateFields` →
  `vThreadDocFields`, `vProjectCreateFields` → `vProjectDocFields`,
  `streamingMessagesFieldsWithoutState` → `streamingMessagesFields`,
  `userSettingsFieldsWithoutUserId` → `userSettingsFields`. Clearing the last
  four surfaced three real bugs the empty argument type had hidden; the worst was `streamingMessages.stateKind` being written by
  nothing while three index reads depended on it.

## Duplicate `@lunora/*` copies

**Every `@lunora/*` package resolves to ONE version (2026-12-31, `cli` 584, after `pnpm dedupe`)**; before it, `errors`
(120, 126) and `ratelimit` (204, 206) had two, because `agent` 6 and `auth` 310 take the older one by range. The counts of
peer-hash variations of `client`, `react`, `server` and `shard-engine` are the same as on the version before. Earlier,
`queue`, `bindings` and `platform` had two copies (2026-11-21), none branded, so they cost nothing. That is not the
steady state: the meta-packages (`cli`,
`codegen`, `lunorash`, `studio`, `react`, `agent`, `runtime`, `server`) pin their
siblings _exactly_, so whenever they lag the `alpha` dist-tag by different
amounts pnpm cannot dedupe. Re-count rather than assuming:

```bash
grep -oP "'?@lunora/[a-z-]+@\K[0-9][^(':]*" pnpm-lock.yaml | sort -u
```

**Bump the cluster together, and align to what the meta-packages pin — not to
`latest`.** Check the consuming meta-package's `dependencies` before picking a
version: `@lunora/react@93` depends on exactly `@lunora/client@88`, and taking
the published 89 split the branded `LunoraClient` into two copies, producing four
assignability errors whose two sides print as identical-looking `.d-<hash>` paths.

A duplicate only costs anything when a **nominally-branded** type — a class with
a `private` or `#` member, compared by declaration identity rather than
structurally — from one copy meets the other **inside a single tsc program**.
Both halves matter, and checking is cheap:

```bash
grep -rhoE "^[[:space:]]+(private|#)[A-Za-z_]+" <pkg>/dist/*.d.ts | sort -u
```

Only `client`, `workflow` and `auth` are branded. For everything else extra
copies are structurally interchangeable and an override buys nothing.

**Do NOT add overrides for `client`/`server`/`workflow`/`codegen` and friends.**
Forcing one version overrides the exact pins the meta-packages shipped with, so
`codegen` and `cli` would run against siblings they were never built against —
and since `codegen` emits `_generated/`, that trades a hypothetical type split
for a real risk of wrong generated output. Align the _catalog_ to each
dependency's consuming cluster instead.

Two traps when investigating:

- **Resolution is per-file-location, not per-project.** `apps/web` compiles
  `backend/lunora/_generated/api.ts` as source, and that file's `lunorash/*`
  imports resolve from `backend/node_modules`, which `apps/web` has no path to.
  A probe file dropped in `apps/web/src/` fails with TS2307 and proves nothing.
- **A version present in `node_modules/.pnpm` is not necessarily resolved.** pnpm
  does not prune the store on downgrade. The lockfile is the authority; confirm
  with `find node_modules -maxdepth 5 -type l -lname '*<pkg>@<version>*'`.
