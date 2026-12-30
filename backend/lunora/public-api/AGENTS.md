# PUBLIC API — AGENT NOTES

## INVARIANTS

- **Public v1 API + `neore` CLI** (`backend/lunora/public-api/`, `apps/cli`) —
  one route table (`routes.ts`) feeds both the hono router and
  `/api/v1/openapi.json`; most handlers call an EXISTING public procedure
  through `ctx.runQuery(api.…)`. The exception is `events/poll`, which calls
  `internal.public_api.events.pollEvents` (the Events log has no public
  procedure), so the router, not a procedure, enforces its scope and limit.
  The `api.…` path works because `server.ts`'s
  `resolveIdentity` resolves an API key to the key owner's `userId` on
  `/api/v1/*` ONLY (and nothing but a key there — no JWT, no cookie), so the
  procedure's own auth, access checks and limits run unchanged; scopes and the
  per-key limit are the router's job. **The runtime splits a resolved identity:**
  `userId` becomes `ctx.auth.userId` and `ctx.auth.getIdentity()` returns the
  OTHER claims without it — read both (`readApiKeyIdentity(claims, userId)`).
  The canonical key store is better-auth's `apikey` table (plugin rate limit
  OFF — its default is 10/day).
  `permissions` is server-only on `/api-key/create`, so scoped keys are minted by
  `auth_api_keys.createScopedApiKey`. `auth.api` is typed without plugin
  endpoints (`buildAuthOptions` returns plain `BetterAuthOptions`) — use
  `ApiKeyAuthApi` from `public-api/identity.ts`.
- **`GET /policy`** (`neore policy show`, scope `models:read`) — an API key resolves to a user with NO session, so it has no active organization; the route names them instead: `auth_organization_policy.listMemberOrganizationPoliciesQuery` (internal) reads the key owner's memberships from the PRIMARY (a person just removed reads nothing), answers each organization's policy, revision, role and `canEdit`, and a policy that no longer parses as `unreadable`; it pages on the member rows' native cursor (`limit`, `cursor`), never cutting the list. A named organization the owner is not in answers `not_found`. Never route it to `getOrganizationPolicy`, which would answer "no policy" for every key.
- **`clientMessageId` on `/chat`** — forwarded to `runChatStart` (`chat/start-claim.ts`), separate from
  `Idempotency-Key`. A retry answers 200 with `duplicate: true` (not 202), and the start's 409/422 map to
  `chat_start_in_progress` / `client_message_id_reused` in `chatStartError`; keep the zod rule in step with
  `isValidClientMessageId`.
- **`fresh` on `/chat`** (the CLI's `thread send --fresh`; MCP `send_message`) — `runChatStart`'s `freshContext` option makes
  `saveStartPrompt` run `/clear`'s own `clearContextRowHandler` (owner only, not mid-reply) in the save's transaction, with or
  without a `clientMessageId`: reset and prompt commit together, and a refused or repeated send never clears. A failed one is
  refunded unless a retry holds its claim. Refusals reach the caller through `fromProcedureError`. A new thread has nothing to
  clear. Part of the `clientMessageId` fingerprint. Not a `/chat/start` body field: the app clears through `clearContext`.
- **`reasoningEffort` on `/chat`** — an integer 0 to 100 (the app's slider scale; the CLI's `--effort`), forwarded to
  `runChatStart` as the send's effort. The MCP `create_thread` and `send_message` tools take it too, as they are this route.
- **`POST /threads/{threadId}/runs/{streamId}/stop`** (`stop_run`) — calls `chat_functions.stopRun`, whose live check and stop are one
  transaction (`stopActiveForThread`). A run that is not live stops nothing; `readRunStopOutcome` says why, and the route answers 200 with
  the final `status` for the thread's latest ended run (a retry reads the same), 409 `run_superseded` when a newer run or app edit has started since (`threads.runSeq` past the run's own, which every
  stream insert, edit save and chat media reply (`takesRunSeq` on its save) takes in `takeThreadRunSeq`, so a purged replacement still counts; a tool-approval continuation
  keeps its paused run's number via `continuesStreamId` (a key naming no stream takes none), a browser-local reply takes its number at save (`saveLocalTurnHandler`), not at start, and headless replies take none), and 404
  for an id that is no run of the thread. `stopRun` takes `streamId` as a bounded string, never `v.id`, so an id that passes the route's path check but names no run answers 404, not a validation 500; one the path check refuses (`idParameter`) answers 400.
  Ended streams are purged after `STREAM_RETENTION_MS`, after which their id answers 404. A run that failed reads `error`
  (`runFailed`, set with its last chunk) though that chunk closed the stream as `done`. Outcome and `status` are the NAMED stream's: an approval pause ends it `done`, and the continuation (a new stream, same `runSeq`) is neither stopped nor reported by that id.
- **Memory reads by key** (`GET /memories`, `search_memories`, `get_memory`) return rows only through
  `memory/key-reads.ts`: the user's own current facts, never a bot's or project's, never from a locked chat; memory off
  answers `forbidden`. Its search has a per-user limit (`memory/search`) on top of the per-key one.
- **Chats on a computer** (`computer-routes.ts`, scope `computer_chats`, never a default and not in "Full access"): thin over `acp/key-chats.ts` and `acp/key-runs.ts`, whose rules and
  threats are in `docs/agents/acp-key-chats.md`. A send answers 202 and never waits: the agent works on the computer. A run is read and stopped only when a key
  started it (`hostOrigin`), in an open chat of the owner's; do not let it become a second way to read what the person's own turns got. No route answers a request
  or a question of the agent, and none may. `/chat` keeps refusing such a chat and names the route. `REFUSALS` there words the closed list of `acp/lib/key-refusals.ts`: a new one does not compile until it does.
