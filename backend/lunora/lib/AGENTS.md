# BACKEND LIB — SHARED PRIMITIVES

## INVARIANTS

- **Background model calls follow the user's model filter rules.** `getUtilityModel`
  (`backend/lunora/lib/utility-model.ts`) takes the user's `modelFilterRules` in its
  context (`loadModelFilterRules(ctx, userId, space)`: the type refuses a `userId` without them, and a call without its
  organization's space; `auth/AGENTS.md`), picks the
  first candidate the same predicate as the backup model allows, and hands the rules to the
  gateway (where `requireZDR` / `denyDataCollection` route). When none is allowed it throws
  `NoAllowedUtilityModelError` and the step is skipped (the low-risk classifier, which is
  `strict`, fails closed = ask). Titles, categories, summaries and follow-ups build their own
  agent: use `resolveBackgroundModel` there, never a bare `getAgent(DEFAULT_…)`.

- **Claim-once and crypto primitives** — `lib/claim-once.ts`
  (`idempotencyClaims`: messenger events, trigger webhooks, queue jobs) and
  `lib/crypto.ts` (`timingSafeEqual`, HMAC/digest helpers, the one
  `SIGNED_REQUEST_WINDOW_MS` for third-party webhooks). Do not add another
  dedupe table or another comparison loop.

- **Storage access** — user files are PRIVATE. Server code reads them through
  `ctx.storage` (`lib/storage-read.ts`), never over HTTP; anything that must
  hand a URL out (download link, model provider fetching an attachment) gets a
  short-lived SIGNED URL from `ctx.storage.getSignedUrl`. Serving those is the
  APP's job — `lib/signed-storage.ts`, mounted as catch-all `GET /*` LAST in
  `http.ts` (keys contain slashes). `ctx.storage.getUrl` is an UNSIGNED URL
  nothing serves — do not use it. Needs `STORAGE_SIGNING_SECRET` (required
  outside development). **`verifySignedUrl`'s `expectedHost` wants a full
  ORIGIN** (`http://localhost:8788`) despite its name; a bare `host:port` fails
  every signature as `bad_signature`. There is NO public bucket
  (`R2_PUBLIC_URL_BASE` is gone): nothing persists a URL to our own storage.
  Messages store `storage:<key>` refs (`lib/storage-ref.ts`), re-signed on READ
  by `agent/stored-media.ts` — in the model context builder
  (`agent/client/search.ts`) and in the UI queries (`agent/display-media.ts`,
  bucketed expiry so a cached query result stays stable); vault rows sign their
  `key` on read (`vault/lib/display-url.ts`). A user message's media is only
  signed when its key belongs to one of that message's `fileIds`, and every
  client-supplied file id passes `agent_files.getFileForUser` (grant in
  `chatFileAccess`, or already attached in a thread the caller can read).
  **Bytes never ride in an RPC body** — Lunora caps a JSON RPC request at
  1 MiB (`413`). **Every upload goes over TUS to the upload route**
  (`lib/upload-route.ts`: `POST|PATCH|HEAD|DELETE /uploads[/:id]` for the
  session, `/api/v1/uploads` for API keys with `knowledge:write`) —
  `@lunora/storage/upload`'s `createUploadHandler` over
  `createR2BindingUploadStorage(env.FILES)`, no S3 credentials, the same under
  `lunora dev`. The web side is `apps/web/src/lib/upload/upload-file.ts`
  (`@lunora/client/upload`'s TUS adapter, 5 MiB chunks, progress; the bearer in
  the `Authorization` header, never the URL). The handler is built PER REQUEST
  for the resolved caller: the object key is `uploads/<userId>/<generatedId>`
  (never client-chosen — the codegen advisor ERRORs on a storage key taken
  from args), in-progress state lives under `upload-state/<userId>/` (another
  caller's upload id is a 404), a create declaring more than its declared
  type's chat cap (`uploadLimitFor`) or no size is a 413, a type off
  `CHAT_UPLOAD_ALLOWED_MIME` a 415, each create is charged to `uploads/create`, and
  `GET` is a 405. The allowlist is one list (`UPLOAD_ALLOWED_MIME`, exported as `@neore/backend/upload-file-types`): the web picker, the knowledge and vault dropzones and the phone derive theirs from it, never a copy of their own. A new type there needs a `content-sniff.ts` rule (zip signature for a zip container). That is only the client's DECLARATION: the finalize
  procedures take the staged object by `uploadId` alone, rebuild its key from
  the caller's identity and check the REAL bytes (`takeStagedUpload`: size cap,
  allowlist, leading bytes, then the staging object is deleted; it reads the object whole, for the vault and the
  feedback form) —
  `file.finalizeChatUpload` (`finalizeStagedUploadFile`) holds at most one part of the object: one download answers the
  checks, then `lib/staged-copy.ts` writes a file of up to 5 MiB with one `store`, and hashes a larger one as a stream (counting
  the bytes against the cap, checking the leading bytes as they pass) and copies it as a multipart upload pinned to the etag
  it hashed, the same store reference media uses; it dedupes by hash into `chatFiles` (each new upload its own `agent-files/<sha256>/<uuid>`),
  `vault_functions.saveVaultFile` moves it to a server-minted key (5 MB cap),
  `chat_import_functions.startImportJob` hands the staging key to the import
  workflow, which deletes it when done. The route schedules a reap of each
  staging key an hour after its upload is created; the shard housekeeping sweep
  (`file.sweepStagedChatUploads`) is the backstop and also drops upload state
  untouched for an hour. There is no signed `PUT` path any more.
  `purpose=knowledge` (never for a guest) is not staged: it writes to the final key `knowledge/<userId>/<uploadId>` (knowledge types, 5 MB, or 2 GiB where the
  document-jobs gate is open), outside the sweep and the hour's reap; it is reserved against the knowledge quota and its own reap deletes it
  only while no `knowledgeFiles` row names it (`knowledge/uploads.ts`).

- **Guest merges** (`lib/account-merge.ts`; [reference](../../../docs/agents/guest-merge.md)): keep every step safe
  to run twice; save progress through `releaseMergeLease`, never from the job payload; every writing step checks the
  lease generation first. Import markers, progress records and the pins-left signal never get a time to live. Every
  stop (cap, sweep drop, erasure, gone account, shared store) ends its markers and keeps the guest. Every step that
  writes guest data on the new account's side, or takes a copy back, checks both erasing markers first
  (`stoppedForErasure`); what moved before stays the new account's. A copy of a row the guest deleted (before or
  during the clear) is taken back only while it matches its import marker; the marker stays. A guest memory that is an older version
  (`supersededBy`) of a copy the account deleted is not copied; its marker is written, and a cleanup record
  takes what was copied of it and its digest entries; a retired memory is copied without its vector
  (`recordMergedMemoryCleanups`: cheap rows in the import's write, the work in the cleanup jobs). A guest digest, copied after the memories, is pruned of memories
  not on the new shard by the delete rule (`withoutGoneMemories`, `digestAfterRemoval`); one without `sourceIds`, or past the page's source-read caps (`DIGEST_SOURCE_LOOKUPS_PER_PAGE`, `DIGEST_SOURCE_BYTES_PER_PAGE`; only real reads are charged), loses its summary. Trigger- or sync-kept
  fields (`DERIVED_FIELDS`) stay out of digests and keep the new shard's value. A run-cap stop leaves a stop record,
  read before any lease or record. A row the new shard keeps (`kept`) is read past, and the `guest` step then stops
  for good, keeping the guest.

- **Secret detection** — `packages/ai/src/utils/secret-redaction.ts` (`redactSecrets`, `containsSecret`;
  `@neore/ai/utils/secret-redaction`, re-exported at `lib/secret-redaction.ts`) is the one detector, shared with the web composer, for provider keys, JWTs, `Bearer` values, private key blocks,
  `password:`-style values and long random strings. Reuse it for any text the backend
  keeps or forwards; add a shape there (with a keep-case test), never a local copy.

- **Feature flags** — new code reads a flag through `ctx.flags` (`lunora/flags.ts`, `@lunora/flags`; `ctx.flags.boolean("key", false)`), which asks PostHog for the
  signed-in user's id through `lib/posthog-flag-provider.ts` and resolves with the default on any failure. `lib/feature-flag.ts` (`isFeatureFlagEnabled`,
  `readFeatureFlag`) is for code with no `ctx` (a queue job, a sweep) and for the handlers that already call it (handoff, connector tools), which are not moved yet; both share one request (`lookUpFlag`). Never add a second PostHog caller. The two relay flags (`agent-sign-in-relay`, `connector-sign-in-card`) reach every client only through `getRelayFlags` (`devices/relay-flags.ts`, no argument, caller's own id, each flag off on failure); the web hook is `useRelayFlag` (`apps/web/src/hooks/use-relay-flags.ts`), so a client never reads them from PostHog's browser client.
