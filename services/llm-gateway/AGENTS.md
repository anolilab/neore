# LLM GATEWAY KNOWLEDGE BASE

## INVARIANTS

- **LLM Gateway** (`services/llm-gateway/`) proxies **all** LLM and embedding
  calls for token counting, cost tracking and smart routing. D1 for usage,
  separate KV namespaces for rate limits and pricing. `/v1/*` is the public
  surface the browser posts to; `/internal/*` (and the backend-only `/v1/usage`,
  `/v1/cache`, `/v1/events`…) are served ONLY to the backend's service binding —
  see "Services (service bindings)" in `backend/AGENTS.md`. The backend plugs in via `gateway-language-model.ts` /
  `gateway-embedding-model.ts`, which implement `LanguageModelV3` /
  `EmbeddingModelV3` and serialise call options over the binding's `fetch` — so
  every LLM call routes through the gateway with no change to tool execution,
  persistence or the agent loop. `LLM_GATEWAY_SIGNING_SECRET` is now only the
  gateway -> backend direction (chunk polling, usage reports, key validation,
  stream tokens). Billing: 1 credit = 1,000 microdollars, via
  `deductCreditsFromGateway`.

- **Video render queue** — `POST /v1/videos` enqueues and returns 202; the
  Worker's `queue()` handler consumes it. **Cross-config invariant:**
  `VIDEO_RENDER_MAX_ATTEMPTS = 3` in the consumer MUST equal `maxRetries: 2`
  (+ initial delivery) on the `Queues.Consumer` `settings` in `alchemy.run.ts` — a mismatch
  silently drops messages on the final attempt, before the DLQ. Provider keys go
  in `CACHE_KV` under `video_render_secret:{jobId}` (TTL 2h) so the queue payload
  never carries secrets. `markRenderFailed` is idempotent and is called from both
  the render core (non-retryable) and the consumer (retries exhausted, because
  the core leaves the row `in_progress` between attempts).

- **FAL media** — music has no AI SDK V3 primitive, so the gateway calls FAL's
  queue API directly (`providers/music-factory.ts`). Response shapes vary per
  model, so the shape-guessing is isolated and unit-tested on both sides:
  `extractAudioPart` (gateway) and `backend/lunora/chat/lib/fal-media-parsing.ts`
  (`extractFalAudioUrl`, `resolveFalVideoUrl`). Video content-type resolution
  deliberately ignores `output.content_type` and falls back to `video/mp4`.
- `/v1/chat/completions` takes a user message's `image_url` part only as a base64 `data:` image (gif, jpeg, png, webp, valid base64) or an `https:` address that `validateWebhookUrl` accepts; anything else is a 400 before any model call (`inspectImages`). A request holds at most 8 images of any kind and 20 MB of them (inline images count decoded; downloads spend the rest), and a body declared over 40 MB is a 413. A native AI SDK `image` or `file` part is refused. The gateway downloads an address itself (`lib/remote-image.ts`: no redirect, a shared deadline, a byte limit counted as the bytes arrive, no empty image) and passes the bytes on as a `data:` URL; never hand an address to the AI SDK or a provider. A request with an image goes only to a `supportsMultimodal` model: an explicit text-only model is a 400, `auto` needs one whatever the scoring window holds (`selector.ts` too, in its no-eligible fallback), and retries use `candidatesForRequest`. An image counts as about 1,000 tokens (`token-estimator.ts`), not the length of its data.
- **Scoped, budgeted tokens** (`middleware/auth.ts`, `usage/key-budget.ts`, `routes/internal/keys.ts`, `lib/erase-user.ts`). Deny by default, declared per route: `bearerAuth` declares nothing, so it refuses a scoped `api_key_cache` row (`scope` set; `""` and unknown values count as scoped) **and** a row with a `budget`, with a 403. Only the chat route passes `scopedBearerAuth({ metered: true, method: "POST", scope: "host-agent" })`: a scoped token is admitted there on that scope, that method, `application/json` and a budget, and never on a request `/v1/responses` dispatched in-process (`dispatchedFrom`); an unscoped row with a budget is admitted there too, and only there. One reading of the column, `budgetOf` (a positive safe integer): a budget that is set but is not one is refused everywhere, never read as "no budget". The middleware sets `keyBudget`, and the chat route meters a call exactly when it is set, so `/v1/responses` meters too. A metered call goes through `startBudgetedCall`: reserved before a provider is called (input tokens by `estimateInputTokensUpperBound`, output at the forced cap `BUDGETED_MAX_OUTPUT_TOKENS`, the caller's `max_tokens` clamped, an unpriced model a 503) and then charged once by `finish` or `release`, keyed by request id, with the settle registered with `waitUntil` so it lands when the client has gone. A stream cancelled or failed with no reported usage is charged `estimateCancelledUsage` priced like any call, capped at the reserve, and recorded in `usage_log` and reported to the backend with that same cost; a reply with no usage is charged the reserve; a budgeted call gets no fallback model and no structured-output repair, as neither is metered. A 402 is not cached by the idempotency middleware. **Maximum overshoot:** `spent` passes `budget` only by what calls admitted together cost above their reserves: at most the sum over those calls of (actual − reserved). Output cannot exceed its reserve; input is reserved at 1 token per 2 ASCII characters and per UTF-8 byte of anything else, which is not a ceiling for random-looking ASCII (base64 is about 1.3 characters a token), so such a call can pass its reserve by about half its reserved input cost, and by at most the whole of it if ASCII ever tokenized at one token a character; images (2,000 tokens each) and the per-message overhead are estimates too. Concurrency is bounded by the key's rate limit. A call that outlives its 15-minute `key_reservations` hold is swept (the `*/5` cron) and then charged its full cost at settle: never refunded, never charged twice. A settle is not idempotent (a swept hold looks like a settled one in SQL), so `Reservation` settles once in process and a failed settle is not retried. Issue, revoke and erase are `/internal/keys*`, binding-only. Erase (`POST /internal/keys/delete-user`) works in pages: each call makes at most `ERASE_OPERATION_LIMIT` KV, R2 and D1 calls, deletes the user's tokens first, then a page of render jobs (files, job state and stashed keys only while their TTLs could still hold them, then the rows), then a page of cached replies, and returns `{ complete, deleted }`; the caller repeats it until `complete`. A new user-keyed table or KV key must be added in `lib/erase-user.ts` (a test fails for a `user_id` table that is not). Times in `expires_at` are `sqliteTime(...)` text compared with `datetime('now')`: never store an ISO string.
