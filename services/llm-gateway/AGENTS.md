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

- **Forwarded chat bodies are capped** (`MAX_FORWARDED_BODY_BYTES`, `routes/v1/chat.ts`, 413) BEFORE input validation reads them. The routes are named one by one (`/v1/chat/*` would also catch `/v1/chat/completions`): add a new forwarding route to that list.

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
- **Prompt check for media** — `POST /internal/content-safety` (`routes/internal/content-safety.ts`) is `internalAuth` + `inputValidationMiddleware` + `contentSafetyMiddleware` and an empty 204; body `{ messages: [{ role: "user", content }] }` (1 to 4, at least one user message, else 400 so a body it cannot read is never "clean"). A flagged prompt is the middleware's 400 `BANNED_CONTENT`. The backend calls it for image, video and speech prompts, which make no model call (`backend/lunora/chat/lib/media-prompt-safety.ts`), and fails closed when it answers anything else. Ship this route BEFORE the backend that calls it. The middleware itself is unchanged.
