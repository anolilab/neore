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
- **`clientMessageId` on `/chat`** — forwarded to `runChatStart` (`chat/start-claim.ts`), separate from
  `Idempotency-Key`. A retry answers 200 with `duplicate: true` (not 202), and the start's 409/422 map to
  `chat_start_in_progress` / `client_message_id_reused` in `chatStartError`; keep the zod rule in step with
  `isValidClientMessageId`.
- **`reasoningEffort` on `/chat`** — an integer 0 to 100 (the app's slider scale; the CLI's `--effort`), forwarded to
  `runChatStart` as the send's effort. The MCP `create_thread` and `send_message` tools take it too, as they are this route.
- **`POST /threads/{threadId}/runs/{runId}/stop`** — the run id is the `streamId` `/chat` answers. It calls `abortThreadStream` with
  `streamId`, whose live check and stop are one transaction (`stopActiveForThread`), never a check in the route. A run that is not live
  stops nothing: an ended run a newer run replaced answers 409, the latest ended run 200 with its final status (`readRunStopOutcome`); a live run is stopped even when it is not the latest. `streamId` is a bounded string, never `v.id`, so a malformed id answers 404, not a validation 500. No MCP tool:
  the blocking MCP chat tools return no run id.
