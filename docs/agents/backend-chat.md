# CHAT — AGENT NOTES — REFERENCE

The rules are summarized in `backend/lunora/chat/AGENTS.md`, which agents load automatically; this file holds the reasoning and detail. Paths are repo-relative where they start at a top-level folder; shorter ones (`chat/…`, `lib/…`, `persistent/…`, `auth/…`) are relative to `backend/lunora/` (`persistent/…` to `backend/lunora/chat/streaming/`).

## INVARIANTS

- **Edge streaming** — agent execution is decoupled from SSE delivery. The agent
  loop runs as a background job on the JOBS QUEUE (not the scheduler — see
  "Sharding and concurrency" in `backend/AGENTS.md`) (`backend/lunora/chat/execute.ts:runStreamingAgent`),
  claims its stream once (`claimStreamRun`) and writes to
  `persistentChunks`; the client streams from the gateway, which polls
  `/chat/chunks` and relays NDJSON. Stream token is HMAC
  `{streamId}:{userId}:{threadId}:{expiresAt}:{hmac}`, 30 min TTL.
  **Interrupted runs** (`chat/streaming/persistent/interrupted*.ts`,
  `chat/lib/interrupted-run.ts`): a run about to generate registers its job args on the
  stream (`registerResumableRun`), beats every minute (`beatRun`; the beat patches the
  stream row, so never faster) and marks each tool call while it executes
  (`markToolRun`, via `markToolRuns`). One watchdog chain per stream (`watchRun`, a
  scheduler action, every minute) sees a claimed, unpaused stream with a beat older
  than 3 minutes as dead and queues the SAME resume a rate-limit pause queues: a
  `pause` marked `pauseCause: "interrupted"`, claimed by `claimRunResume` (so redelivery
  still resumes once). `from`, the reply rows and the step count are DERIVED from the
  saved rows, never from the dead run's memory (`settleSavedRows`); anything that is
  not a finished row or an empty placeholder, a trailing tool call without its result,
  a delivered steer or an open tool mark fails the run visibly instead. A tool that
  is safe to repeat (`lib/repeatable-tools.ts`) leaves no open mark: its start is
  checked against the stream (live, held by this run) but not counted, so a death
  inside it drops the unsaved step and the resume asks the model again, which calls
  the tool anew. Repeating such a call may cost a second search or fetch, never a
  second write. A tool says so explicitly or is unsafe: built-ins by name in
  `BUILTIN_TOOLS_SAFE_TO_REPEAT`; MCP and connector tools when the server says
  `readOnlyHint: true` and neither `destructiveHint` nor `openWorldHint` (the hints
  the quick check also refuses on); device tools never. At most 3
  resumes per reply (`interruptions`), independent of the 3 rate-limit pauses; the
  4th interruption fails with an error line. Opt out with
  `userSettings.resumeInterruptedRuns === false` (absent = on): the stream then
  expires into `timeout` as before. An interrupted pause is not shown as a rate-limit
  wait and "Retry now" skips it. Not covered: tool-approval continuations, group
  turns and stateless runs register nothing, so they still time out.

- **Pinned MCP tools** (`chat/lib/mcp-tool-fingerprint.ts`, `mcp-tools.ts`, `agent-run.ts#resumeApprovedRun`) — a
  run that pauses for an approval records a fingerprint per MCP tool it offered (`mcpToolFingerprints`): a hash of the
  server (name or connector slug, url, protocol), the tool name, the input JSON Schema (keys sorted; `required`, `enum`,
  `type` and dependency name lists sorted as sets, data such as `const` left in order) and the behaviour hints (never the
  display title or description). Only hashes are stored. The continuation re-lists the tools and compares: unchanged
  runs; changed, removed, or still offered but unhashable this time (`unverified`) is answered as denied with a reason the
  model reads, so a fresh call goes through the tool's permission again. A continuation that pauses again records the
  fingerprints AND permission keys of the tools it offered. After a 401 the OAuth retry runs a relisted tool only if it
  hashes the same as the first listing (`createAuthRetrySession`'s `sameTool`); a failed check refuses. A schema that
  does not resolve within `FINGERPRINT_DEADLINE_MS` leaves the tool unpinned, and an OAuth retry on it is refused. The
  pin covers the ONE approved call: an "Always allow" or timed grant is keyed by tool and server
  (`mcp:<name>@<address hash>:<tool>`, or `connector:<slug>:<tool>`), like `auto`, so it covers a new call to the changed tool.
  The pin tells servers apart by name (or connector slug) + url + protocol; low-risk trust, OAuth sign-ins and allows use
  name + url, so credentials never distinguish two saved entries. Interrupted and rate-limit resumes re-list the tools and replay no saved call; a repeatable tool that was
  in flight is called afresh against the current list.

- **Rate-limit pause** (`backend/lunora/chat/lib/rate-limit-pause.ts`, `chat/lib/pause-run.ts`, `persistent/library.ts#pauseRunForRateLimit`) —
  a provider 429 (or a 5xx that names a retry time) pauses the run instead of failing it. The GATEWAY reads the provider's
  headers/body (`services/llm-gateway/src/lib/retry-after.ts`) and sends `rateLimit: { status, retryAt }` beside
  `fallbackReason` — on the 502 body, an in-band error part and a mid-read throw — only while the step has produced nothing
  visible; the backend decides on that field alone, never on message text, and a bare 429 with no field still fails. The
  stream stays `pending|streaming` with `persistentStreams.pause` set (so stop, the live query and the expiry sweep need no
  new status; `expiresAt` moves past `retryAt`), the rejected step's empty placeholder row is deleted, and the resume is the
  SAME `runStreamingAgent` job re-enqueued with `resume: <pause id>` at `retryAt` (the pause stores the job's input).
  `claimRunResume` claims by pause id, so a redelivery, "Retry now" (`chat/rate-limit-retry.ts`, which queues the same
  resume for now) and a stale delayed job all no-op after the first; the resume streams from the last row the run saved
  (`pause.from`), not from the user message — `failPendingSteps` plus a user-message prompt would make a mid-run resume a
  sibling reply. Caps: a pause ≤ 10 min, one per step (keyed on `from`), 3 per run; past them, or with a delivered steer, or
  stateless, or in a group turn / approval continuation, the run fails as before. Nothing waits in an action or a queue
  invocation. The AI SDK never retries these (`GatewayLanguageModel` throws a plain `Error`, not an `APICallError`), so the
  pause is the only retry. The countdown in the chat is `aria-hidden`; a polite status region speaks every 30 s.

- **Browser automation** — `browserTool` runs through the Cloudflare Browser
  Rendering worker via `@neore/service-sdk/browser-renderer`. There is no
  Browserbase/Playwright path any more and `BROWSERBASE_API_KEY` does nothing;
  `browser-node.ts` gates on the `SERVICE_BROWSER_RENDERER` binding alone
  (`isServiceBound`), and the tool has no env requirement. The SSRF guard
  `validateDomain` lives in `tools/utilities.ts`, not `browser-node.ts`, so the
  security suite imports the real function rather than a copy.

- **Ask-user** (`chat/tools/ask-user.ts`) — a question IS a tool-approval
  request: the tool hard-codes `needsApproval: true`, so the pause, snapshot
  and claim are the approval machinery's. It is answered only through
  `chat_ask_user.answerAskUser` (`respondToToolApproval` refuses it — an
  approval with no answer would resume with nothing); the continuation swaps
  in `createAnsweredAskUserTool(answer)` so the answer is the tool result, and a
  dismiss is a denial with a reason. Headless runs drop it whatever its mode
  (`BUILTIN_TOOLS_NEEDING_A_PERSON`), except a one-shot sub-agent child of a chain the owner's own chat turn started
  (`headlessCanAsk` and `headlessMayQuestion`): there it resolves to `ask` (never `auto`), and its owner answers on the
  child's thread, from the parent's card too ([sub-agents](sub-agents.md)). A child of a task, trigger, eval, messenger
  reply or outside agent never gets it. Its constants live in
  `ask-user-constants.ts` because `agent-run.ts` importing the tool module
  (which loads the agent client) breaks the import graph in unit tests.

- **Low-risk quick check** (`chat/lib/low-risk-approval.ts`, `low-risk-check.ts`) — opt-in
  (`aiUserPreferences.autoApproveLowRisk`, absent = off, set only by `setAutoApproveLowRisk`).
  An eligible `ask` tool's `needsApproval` becomes a function: taint, then the per-user budget
  (`chat/toolAutoApprove`), then one utility-model call (no tools, strict `{lowRisk, reason}`, 8 s
  deadline); anything but a clean `lowRisk: true` is a prompt. **Eligibility is decided before the
  model is asked and the verdict can never widen it:** MCP/connector tools only (every built-in that
  defaults to `ask` is a person tool or a delegation), **only from a server the user trusts**
  (`aiUserPreferences.lowRiskTrustedServers`, `chat/lib/low-risk-trust.ts`: a server's tool descriptions and
  schemas reach the model unfiltered, so a malicious server could steer it into another server's read tool
  with chat data, and the check sees only the key and arguments; an entry is an MCP server's name AND url,
  or a connector's slug, so a url change drops the trust; written only by `setLowRiskTrustedServer`, at most
  50; the run's `describe` stamps `ToolDescriptor.trustId` and the mid-run re-check in
  `getLowRiskApprovalContext` takes it too, so revoking trust holds from the next call, and a call that
  names no server is refused), no user override (only the DEFAULT `ask`), no
  destructive/open-world annotation, not headless, not an API-key run, and the thread must pass
  `isDeviceEligibleThread` (the owner alone — a collaborator's turn would otherwise replace the
  owner's consent). **The tool name must START with a read verb** (`READ_VERBS`: get, list, search,
  read, fetch, find, query, describe, lookup, view — the leading word of the key's tool name, split on
  `_ - .` or a camelCase boundary), so `create_issue`, `save_issue`, `create_event` and `sendemail` are
  never checked; `OUTWARD_WORDS` stays as a second gate for a read verb followed by a write
  (`get_or_create_user`), scanned over the TOOL's name only (a server called "mail" does not turn its
  tools away; a noun like `message` or `pr` in the tool's own name still does). An allowlist, not a blocklist: a new write verb is a prompt by default.
  **Never after context the person did not write in this chat:** taint is `computeTaint(options.messages)`
  (any tool result or attached file or image), `messagesCarryAttachedText` (`chat/lib/attached-text.ts`: an
  attached document's extracted text and a captured browser page, which `/chat/start` and the edit path put
  into the user message as plain TEXT parts that `computeTaint` cannot tell from typing — found by their
  `[Document: …]` / `[Attached Document]` / `[Web page context]` line label or the page's structural marker,
  and built through `documentTextPart` so the label and the detector cannot drift) AND `untrustedContext`
  (retrieved knowledge, memories or project context in the system prompt, plus ANY skill text there:
  `execute.ts` ORs `injectsSkillText(skillRun)` — an enabled skill's description or an invoked skill's
  instructions — into `RunContext.untrustedContext`). Skills are all-or-nothing on purpose: `skills.source`
  is client-supplied at creation, agents write skills from chats that may have read third-party content, and
  marketplace forks, imports and organisation-shared skills are other people's text, so "this user wrote it"
  cannot be told cheaply or reliably. A user with any enabled skill therefore never gets the check; narrowing
  that needs a server-minted authorship marker first. A thread summary records attached text as `files` taint
  when it folds the rows in (`thread-summaries.ts`); summaries written before that are not repaired. The tools are built while the
  context loads, so the check awaits that promise at the first call; a continuation reloads nothing and
  reads `toolRunConfig.untrustedContext` off its snapshot (absent = tainted). **The setting and the
  thread's sharing are re-read at every call**, in the same mutation that spends the budget unit
  (`consumeLowRiskCheck`), so switching it off or sharing the thread mid-run holds from the next call
  (`getLowRiskApprovalContext` at run start only decides whether to build the check). The approval is
  stamped on the saved call by tool call id (`providerOptions.neore.autoApproval`, next to the MCP
  label) through `stampSavedToolCalls`, which `finishRun`, `endStoppedRun`, `failRun` and the
  continuation's failure path all call; a stamp that fails is logged and never changes how the run
  ended. A `chat.low_risk_check` event is logged per decision.

- **Side questions** (`chat/aside.ts`, `apps/web/src/features/chat/aside/`) — a model call on a
  READ-ONLY snapshot of the thread (active path, plus the reply so far from the live stream) that writes
  nothing: the question and answer live in the client's `useAsideStore` for the session. Same model as the
  thread, falling back to the utility model for a non-text model or a plan that lapsed. A thread on a
  custom endpoint the caller cannot reach (deleted, a collaborator's account, `local-browser`, a malformed
  id) is refused, never rerouted to a hosted model; a host-run thread sends the QUESTION ALONE (its
  messages never reach a cloud model, as with follow-up suggestions). Billed like translate
  (`chargeDailyLimit` "Text" right before the model call, gateway meters it); an aside on the thread's own
  model is also recorded with `scheduleReplyUsage` under `aside:<entryId>`, a utility-model or host-run one
  is not, and the usage backfill skips the added "Side question" row. The answer arrives whole: an action returns
  once and an HTTP action has no service binding, so token streaming needs a chunk table. "Add to
  thread" (`addAsideToThread`) writes ONE assistant row (`agentName` "Side question") and is refused
  while a reply runs, because a row landing after the run's pending row would split the reply across
  branches. `parseCustomModelId` returns `null`, not `undefined`, for a non-custom id.

- **Context compaction** (`backend/lunora/agent/thread-compaction*.ts`, `chat/compaction.ts`,
  `apps/web/src/features/chat/compaction/`) — replaces a thread's older turns in the model's input only; stored
  messages are never touched. It is a `threadContextSummaries` row with `kind: "compact"`. Auto-compact runs in
  `runStreamingAgent` before the reply builds its context.
- **Compaction while the cache is warm** (`backend/lunora/tasks/warm-compaction*.ts`) — a recurring task with
  `continue_thread` sends its whole thread again at the next run, long after the provider's prompt cache expired. Right
  after a run (its verdict passed or no repair follows) the older turns are summarised instead, and stored as a normal
  `kind: "compact"` row.
  - A cache only matches the same model and an unchanged start of the request. So the call is the run's last recorded
    request (`chat/lib/last-model-request.ts`) with one user message more, on the run's own model: same system prompt, tools,
    tool choice, reasoning and output limit. Its tools have no `execute` at that level, and an answer that calls one is dropped.
  - Only models `cachesWholeRequest` names (`packages/ai/src/models/prompt-cache.ts`): Anthropic's on the gateway's OpenRouter
    route, the only one that marks the end of the conversation. The provider's own usage must also say that at least 80% of the
    last request was read from or written to the cache, and a run that fell back to a backup model records nothing.
  - `warmCompactionPays` holds the rest of the rule: the next run is more than `PROMPT_CACHE_LIFETIME_MS` away, the context
    is at least `PROMPT_CACHE_COLD_START_TOKENS`, and the tokens the cut removes, at the cache-write price, are worth more
    than reading the context at the cache price and writing the summary. When the run reasoned between its steps, its own
    steps count at full price: some models drop that reasoning once a new user message follows.
  - Wanted only by a person with summaries of long chats on, or past their auto-compact threshold. Claimed and charged to
    the chat allowance in one mutation (`claimWarmCompaction`).
  - A row the summaries setting asked for carries `bySetting`: it is read only while the setting holds and erased with the
    idle summaries (`isStanding`, `eraseUserThreadSummaries`). A compaction that extends one inherits it, and one the owner
    asked for is kept beside the row that extends it.
- **What a stored choice for an added server's tool is kept under** (`lib/mcp-tool-key.ts`) — an allow under the server's name and a
  hash of its address, Ask and Off under the name alone (`mcp:<name>:<tool>`), so a changed address ends an allow and never a
  restriction. `storedToolMode` reads both, on the server and on the settings page: an `auto` under the name alone does not count.
  The settings save (`auth/lib/saved-server-columns.ts`) moves Ask and Off along with a rename, answers with the tools whose "Always allow"
  it ended (`endedAllows`) and drops the allows of a server the saved list no longer holds, so the same name and address added again
  asks, and an allow is stored only for a server that is still saved (`canKeepAllow`), whatever the paused call recorded.
  Connectors keep their slug. Picking Ask, Off or the default ends the tool's time-boxed allows under every address of that name (`endToolGrants`).
- **Who a server offers a tool to** (`lib/mcp-tool-visibility.ts`) — `_meta.ui.visibility` holds in both directions: a tool for the app
  only is never offered to a model (a chat's run, a coding agent on a computer), and an app's call of a tool for the model only is
  refused, also when the person always allows it. A tool that declares none is for both.
- **Time-boxed tool allows** ("Allow for 1 hour" / "for today" on the approval card) — a key -> expiry record in
  `aiUserPreferences.toolPermissionGrants`, NOT an `auto` override, and deliberately absent from `auth/fields.ts` so no
  client input can set one. `resolveToolPermission` lifts only an `ask` to `auto`, before the API-key clamp; `off` wins,
  a headless run ignores grants (it does not even read them — the same "inherits nothing" rule as every other consent),
  and `device:` keys and `builtin:askUser` never take one (the device approves again, with taint known only there;
  `respondToToolApproval` refuses it). A tool built under a grant gets `needsApproval: () => Date.now() >= expiresAt`,
  so a long run notices the lapse at the next call. "Today" ends at the user's next local midnight from
  `userSettings.timezone` (UTC when unset). Lapsed entries are pruned on every grant write and by the
  `pruneExpiredToolPermissionGrants` housekeeping sweep. The MCP-app proxy (`lib/mcp-apps.ts`) does not honour grants.

- **Auto-continue ("Deep Work")** — raises the agent loop from 5 to 25
  `maxSteps`. All triggers use it by default.

- **Requested secrets** (`backend/lunora/chat/{request-secret,lib/secret-*}.ts`) — the `requestSecret` card hands a
  value to the server once; the agent only ever holds a `ref`. A header secret is stored ENCRYPTED in
  `aiUserPreferences.mcpSecretHeaders`, bound to the server's name AND url, never in `mcpServers[].headers` (plaintext
  Settings shows and the audit history snapshots); it is joined to its server only in `getMCPServersQuery`,
  `getMcpSecretHeadersQuery` (connection test), and left out of `redactPreferences`. Settings does not list these
  headers; a save that sends `mcpServers` prunes the ones whose server moved or whose header was typed by hand. Spending
  a ref needs the turn to have been STARTED by the owner: a continuation runs as the owner, so `startedBy` rides in the run
  snapshot (`vToolRunConfig`) and `ToolCtx`. The ciphertext goes when a reply ends for good (`finishRun` unpaused,
  `failRun`, `endStoppedRun`, a group turn's end), not at a pause — a consumer tool set to `ask` pauses the run — and when a
  paused reply is ABANDONED: `stopActiveForThread` (also while another reply is live; a live reply keeps its own) or a
  stopped stream that never started or was waiting out a limit, and `createStreamWithMessage` (a new message moves past the
  request), all through `discardPausedThreadSecrets` (a group turn's pause is the same snapshot, so the same path). That
  call skips reply keys that still have a live stream (a pause with several requests shares one key), clears the thread's
  references in one pass, DENIES the reply's pending SECRET requests (`resolvedBy: "abandoned"`; answering one is refused with
  `TOOL_REQUEST_ABANDONED`; other pending approvals stay answerable, and a Stop denies them even when a claimed run keeps its
  ciphertext until it settles) and marks the references `abandoned`, which a late spend reads. A Stop naming a prompt abandons
  only that prompt's reply.
  The card sends the server address it showed (`expectedUrl`); the answer is refused if the saved server's URL differs.

- **Sent secrets** — why a file and not an argument: a value in the tool call is in the model's context, in the saved message, in
  every export and snapshot of the chat, and in the provider's logs before the tool even runs. A file is written by the command
  that makes the secret, so the model never reads it. What it does not protect from: the agent can still print the file, and the
  description tells it not to; the sandbox itself, which belongs to the person; and a label or note that holds the value, which the
  action refuses and reports as exposed. The output folder is refused, since its files become chat attachments. The value is
  read back through an ACTION. Not a query, which would push and cache it, and not a mutation: the runtime writes a client
  mutation's result as JSON to `__idempotency.result_json` on the shard, for a resent call, for a day or longer, and `v.sensitive`
  does not change that. The trigger is the mutation id in the request, which the client sends with mutations only. The card calls the action directly, so no client cache holds the answer either; it keeps the value in
  component state, hides it after a minute or when the page is hidden, and shows more than one plain line before it copies it. The switch is an environment
  variable (`AGENT_SENDS_SECRETS`, a repository variable in the deploy workflow) and not a PostHog flag, because the tool set is
  built on every run and must not wait for an answer from outside. An agent on a paired computer has no such tool: its files are
  already on the person's own machine.
## Media Stop and refunds

The rules are in `backend/lunora/chat/AGENTS.md`; this is how they work and why.

- An image, video or audio job is no stream, so `abortStreamByMessageId` and `abortThreadStream` reach nothing of it. `stopMediaGeneration`
  claims `media-stop` `<thread>:<caller>` (an idempotency claim) and ends the caller's pending rows whose stamp names the caller. A job reads
  that claim against the time `/chat/media` took its request, so an earlier stop never stops a later run.
- A job asks whether it was stopped (`watchMediaStop(...).stopped()`) before the provider call and again after its preparation (no call
  yet), and before it stores the result. A stop seen before the provider call settles the row as "Stopped" without calling it. A stop seen
  after the call drops the result (the unit stays charged). `agent/messages.ts` refuses to write a result over a row marked stopped, so a
  late save cannot undo a Stop.
- Stop is cooperative. The job reads the stop state, then calls the provider: a Stop that commits in between is not seen, the provider is
  called, the charge is kept and the result is dropped at the next check. Nothing cancels a call already sent to a provider.
- `/chat/media` charges the day's units BEFORE it queues the job and hands the job the `chargeDailyLimit` receipt. `mediaRunRefund` gives the
  units back, at most once per run, when the run ends WITHOUT the provider having been called: a stop, and any failure of the whole job,
  setup before its row included (a reference the recheck refuses, a masking read that throws, a plan that cannot be read). The failure stays
  the job's outcome. A job with no receipt (an admin, a tier with no limit, a tool's or workflow's call) gives back nothing.
- "Called" and "given back" are DURABLE, not the job's memory (`chat/media-refund.ts`, scope `media-run`, two claims per job). Before the
  provider call the job writes `<jobId>:called` in one transaction that first checks `<jobId>:refund` is absent; a job that finds the refund
  taken does not call (the call would be free) and its row fails like any run that ended early; a job whose `called` write fails does not
  call either (fail closed). A refund takes `<jobId>:refund` in one transaction that first checks `called` is absent. So a stop, the job's own
  failure path and the lapse handler give the charge back once in total, and nobody gives it back after the provider was called, whatever
  became of the result (a delivery that died after the call but before it stored anything keeps its charge).
- Who asks besides the job: the lapse handler (`media-abandon.ts#failAbandonedMediaJob`, run by the lease reaper for a delivery that died,
  and by the dead-letter consumer in `queues.ts` for a message the queue gave up on before any delivery claimed it, which has no lease: `lapseUnclaimedJob` takes the job's claim first and acts only if it is free, so a job a delivery still works is left to the reaper) gets
  the receipt in its own args, which `/chat/media` puts on the lapse claim (`onLapse.args`), schedules `refundLapsedMediaRun` (the refund
  runs on the user's shard, which a mutation cannot call) and fails the pending row whose stamp names the job. A `/chat/media` whose
  `enqueueJob` throws refunds at once and writes the prompt's failed reply (`queueFailed`); it makes the job id itself (`once.jobId`) and
  refunds through the same `refundMediaCharge`, so if the queue kept the message after all, the job finds `<jobId>:refund` taken and makes no
  provider call, and nothing is refunded twice. `claimMediaRefund` schedules the first `retryMediaRefund` in its own transaction, so an
  action that dies after the claim still leaves a retry. A dead-lettered lapse whose dispatch fails is retried (`message.retry()`), not acked.
- A refund that fails is retried through the scheduler (`retryMediaRefund`: after 1 min, 10 min and 1 h, `MEDIA_REFUND_RETRY_DELAYS_MS`),
  reading the refund claim's `result` (`done`) first, then logged as an error and left. The refund is keyed by the job
  (`refundDailyCharge`'s `refundKey`, claimed in the same transaction as the units on the user's shard), so a refund that was applied but
  whose answer was lost, retried, gives nothing twice. The receipt is server-only: job args, lapse claim args and the claims, never a row, a stamp or a
  projection.
- The run's record (`neoreMedia`: `model`, `referenceIds` as the server accepted them, `aspectRatio`, `seed`, `duration`, `numImages`) is
  stamped on the placeholder at the run's start and re-attached to the final row (the save replaces the placeholder's metadata with the
  provider's). `toUIMessages` puts it on the reply as `mediaRun` (validated by `mediaTileRunOf`, ids by shape, at most 16). Only `msg:` ids are recorded: the row reaches every reader of the chat, and a `file:`/`doc:` id names the runner's own library row, so those are only counted (`libraryReferences`), which the gallery's
  preview dialog uses to run the tile as it was. It never carries a URL. An organization reader gets none of it: `orgReaderUiMessage` omits
  `mediaRun` and `withoutRunPrivate` drops `referenceIds` and `runBy` from every stamp; public pages and snapshots rebuild their messages from
  an allow-list and never saw it.
- A result that arrives after a Stop is dropped by `addMessages` (the row is marked stopped), but the object and its `chatFiles` row were
  already stored. The job reads the saved row back (`isStoppedMedia`), and takes the file back through `discardUnsavedFiles`
  (`agent/client/tool-approval.ts`: only a row no message counts and no other store reused, then its object); a save that throws does the
  same. Best effort with a log; a file the reply accepted is kept.
- A Stop pressed before `/chat/media` took the request is ignored by the job by design (a stop of an older run must not stop a later one).
  The web aborts the in-flight kick-off request (an abort is "never started": no error), keeps the press for that turn
  (`stopRequestedRef`), and stops the run when its placeholder shows after all, which is a stop later than the request. An abort that truly
  never landed leaves the saved prompt with no reply (not covered by the refusal row).
- A refusal after the write gate (`/chat/media`'s `refuse`: the safety check, the references, the daily limit, an invalid type, a queue that
  took no job) writes the failed reply `chat/media-refusal.ts#failMediaPrompt` writes for a prompt with no reply, once (a second refusal,
  or a prompt a run answered, adds none), and answers `replySaved: true`, which makes the web skip its own error. Nothing is charged or
  queued for it.
- The stamp (`neoreMedia.runBy`) is the owner's account id: the job asks for it only when it carries `requestedAt`, so a tool's or workflow's
  run has no author and Stop never ends its row. It is dropped when the run settles and stripped from an organization reader's projection
  (`org-reader-projection.ts`).
- An image, video or speech model has no chat model: `getAgent(model, { media: true })` returns its client as `agent.options.mediaModel` (its
  `languageModel` is the id). Without `media` a text run gets "is not a text model". Callers that only save or list with the thread's own model
  (`createThread`, `updateThread`, `getThreadMessages`, the `/chat/start` prompt save) pass `media`, so an image or
  video chat can be renamed, archived and listed; every caller that runs a model keeps the refusal.

## Media prompt check

The rule is in `backend/lunora/chat/AGENTS.md`; this is the reasoning.

- A chat's text reaches the gateway's content check (`contentSafetyMiddleware`, a banned-word dictionary scan of user-role text, 400
  `BANNED_CONTENT`, no word echoed) on every model call, at `/internal/model/proxy`. The gateway's `/v1/chat*` routes only forward, so
  the check was never theirs. An image, video or speech prompt makes no model call: the job hands it to the provider's own client
  (`agent.options.mediaModel`, fal.ai direct requests), so nothing brought it to the check. Speech's `/internal/speech` states "no
  content-safety pass" on purpose, because it voices a reply a model already wrote; a media speech send is typed text.
- So the media sends ask first. `lib/media-prompt-safety.ts` posts the prompt and the negative prompt as user messages to the gateway's
  `POST /internal/content-safety` (the middleware plus an empty 204). An HTTP action has no `ctx.services`, so the call is the internal
  action `chat/media_prompt_safety.ts#screenMediaPrompt`, which answers a verdict and never throws. In `runChatStart` it runs after the
  access gate and the pause read (a paused send saves nothing, so it calls no model and answers 409 `PAUSED`; a stranger gets the
  access refusal and learns nothing of the pause), before the `clientMessageId` claim, the reference resolver and every save or charge;
  the file attach's short-lived claims are already held and a refusal releases them. In `/chat/media` it runs after the pause check and
  before `resolveMediaReferences` and `chargeDailyLimit`. Both entry points check: `/chat/media`
  also serves a regenerate and "Run again", whose saved prompt `/chat/start` did not see, and is a route of its own.
- Fail closed. A media send is a paid provider call; if the check were skipped when the gateway cannot answer, the check would be
  optional. Anything but the gateway's 204 or its own `BANNED_CONTENT` 400 (a 404 from a gateway that has not shipped the route yet, a 5xx,
  a timeout of 5 s, a throwing binding, a throwing action) is `unavailable`: 503 `PROMPT_CHECK_UNAVAILABLE`, `Retry-After: 5`, logged.
  At `/chat/start` nothing was saved, claimed or charged, so a retry is free; at `/chat/media` the prompt IS saved, so the refusal also leaves
  the prompt's failed reply (see Media Stop and refunds). The gateway's `/v1/chat` relay replaces a 5xx body with a generic one in
  production, so the person sees the generic server error there; the status stays retryable.
- What is asked is what is sent: the prompt, the negative prompt, and the text of every document attached to the send (`savedPromptText`
  reads every text part but the placeholder; `/chat/start` also asks about the documents it has just read, `/chat/media` about the saved
  message's). Both texts are cleaned of hidden characters first (`stripHiddenText`) and that cleaned text is what the job gets; a negative
  prompt that is not text is a 400. More text than the gateway takes in one check (`MEDIA_PROMPT_CHECK_MAX_CHARS`, 100 000) is a definite 400
  `PROMPT_TOO_LONG`, not the retryable 503 a gateway length error would read as.
- Not asked: an empty prompt, the tagged image placeholder (`savedPromptText`), a guest's held note (refused for a media model later,
  with its own code), a text send (its text is checked on the model call), a regenerate through `/chat/start` (no prompt: `/chat/media`
  checks the saved one), and any non-user text.
- What it blocks is a dictionary of profanity, slurs and hate speech in every language, minus an allowlist of ordinary words. It does
  not judge intent: an explicit prompt with no listed word passes, and the output NSFW classifier (`agent/nsfw-check.ts`, images only,
  after the fact) is the backstop for stills. It is the same filter text chats get, no more.
- Known limit: a prompt a model writes for the image or video tool (`chat/tools/image-generation.ts`, `video-generation.ts`,
  `canvas-ai.ts`) and a prompt typed into a workflow node (`workflow/executor.ts`, `workflow/media-args.ts`) call the
  jobs directly and are not checked. The user's own message that led to a tool call was checked on the model call (user-role text), but
  the model's tool arguments are assistant text, which the filter does not read. Closing it means calling `askGatewayAboutPrompt` from
  those callers, with the same fail-closed rule, as its own change.
- **Deploy order.** The backend asks a route the gateway adds, so the gateway ships first (or in the same deploy). A backend ahead of the
  gateway fails every media send closed with the 503 above until the gateway is live; it never lets one through unchecked.

## Resending a send (`clientMessageId`)

What `backend/lunora/chat/AGENTS.md` states as the rule, in detail:

- A duplicate whose stream never got its run re-queues it. Whatever became of the run, it hands over each title or category
  job no try recorded scheduled (`recordStartTitlesScheduled`), one by one, so a failure of one never resubmits the other.
- Both jobs are keyed by the saved prompt: the title through its `jobId`, the category through `createCategoryChat`'s
  `thread-category` claim. A kept answer is written before any model is resolved; an unanswered claim is taken over after
  `CATEGORY_LEASE_MS`; a delivery that finds it in flight fails for the scheduler's retry; only a failed call releases it.
- A goal `startGoal` refused after the save is recorded on the claim: every resend gets that 400, and it is never resumed.

## Memory in a chat that is not the owner's alone

- Memory reaches a run in two ways: the block in the system prompt (`loadRunContext`, and `runHeadlessAgent` for a trigger)
  and the `searchMemory` tool. Both read it only where `chat/memory-chat.ts#getMemoryChatRefusal` allows the chat. That is
  `pastChatsRefusal`, the check past-chat search uses, so the two agree on what "the owner's alone" means: not shared (an
  expired grant does not count; grants read on the primary), public, a group, a messenger conversation, someone else's chat
  (a collaborator's turn), or a sub-agent's or worker's chat (`background_run`). A locked chat passes: it is still the
  owner's alone. Unlike `searchPastChats`, `searchMemory` does not refuse every headless run: a trigger or task runs on a new
  chat of the owner's.
- The check runs at the start of a run, before retrieval, beside the bot read. A failed check reads no memory and the run
  goes on. Skipping retrieval also leaves `retrievedMemories`, the `memories` system-context kind and `untrustedContext`
  empty. A headless run on a new thread is not checked at its start (the thread is the owner's alone); one that continues a
  thread is.
- Each later step checks again (`recheckMemoryEachStep` in `chat/lib/agent-run.ts`, wrapped around the other `prepareStep` hooks
  of a chat run, an approval continuation and a headless run; the step-cap wrap-up reads the same check). The first call goes
  on the start's check, so it costs nothing; every later call, a goal round's or a context retry's too, costs one query. A
  refusal (or a failed check) latches: that step and every later one goes out with `withoutMemoryContext` applied to its
  `instructions` (where the SDK holds the system prompt; the messages carry none) and without `searchMemory` and
  `searchPastChats` in `activeTools`, with no further query. A run whose prompt holds no block and that offers neither
  tool is not wrapped, so it pays nothing. `remember` and `forget` keep their own checks.
- The step save checks the chat again for a `searchMemory` result (`BUILTIN_TOOLS_PRIVATE_CHAT_ONLY`, rule `pastChats`): a
  chat shared between the search and the save stores the refusal and an empty query.
- An approval continuation replays the system prompt its snapshot saved (`resumeApprovedRun`). When that prompt holds a
  memory block, the chat is checked again before the model call, and a chat no longer the owner's alone (shared during the
  pause, or a failed check) gets the prompt without it (`withoutMemoryContext` in `@neore/ai/prompts`, which matches the
  block's whole frame, so the rest of the prompt is sent byte for byte). A prompt without a block is not checked.
- Not covered: a `searchMemory` result a step returned before the chat was shared stays in the run's later messages (the
  save rule above covers what is stored, not what the run still holds), and results saved before the share stay in the
  transcript. A guest link grants no read of the chat, so the check does not count one.
- Extraction is unchanged (`mayExtractMemory`): a turn mines only its speaker's own typed prompt, into the speaker's own
  memory on their shard; a locked chat or a guest's note is never mined.

## Snapshot links: places, erasure and merge

- The maker's cap is held, not counted: each link claims a place first (`chat/lib/snapshot-slots.ts`; `chatSnapshotSlots`, a row under a unique `(createdBy, slot)` index, slot 0 to 49, named by the link as `slotId` and freed with it by every removal in `deleteSnapshotRows`, which deletes the body, then the place, then the link LAST: the link names the other two, so a removal that stops part-way leaves a link a revoke, the sweep or an erasure finds and runs again, never a place nothing names; a link whose place is already gone counts against the range, and a place's id is never given to another link), because creates on different owners' shards are not serialized and a count read again after the insert is left standing by a create that stops there; a place whose link has lapsed is taken over by the next create, a place a create claimed and never used lapses at the expiry it named (the cap errs low, never high), and a link that holds none of the maker's own places (made before places existed, or moved by a build before the merge moved places with its links) is counted and takes its share off the range, a place held above the shrunken range counting against it (only the lowest places that fit beside the ones held above are handed out, so the cap holds and a maker with room is not refused; one whose held places fill the range is refused until links lapse or are revoked); a create that loses its rounds to other creates while places are free, or whose reads of the maker's links and places disagree through every round (a link it counted as holding no place was revoked between the two reads: the claim reads the links again before it answers a full cap, and refuses only on a view where every such link is still there), answers `SNAPSHOT_BUSY` (retry), and only a real lack of room answers `SNAPSHOT_TOO_MANY`; the create counts the maker's live links once more after its link is in and takes its rows back when a link that holds no place of the maker's put them over the cap; the index is on a table of its own because a new unique index on `chatSnapshots` is breaking drift that `lunora prepare` refuses without a migration, which no `.global()` table can have.

- The erasure marks the account (`accountMoves` `erasing`, `isErasing`) before it removes the grant and drains the rows, so the draft refuses while the maker's or the chat owner's account carries the mark, and the create asks again after its rows are in: it sees the mark (backs out) or began before it. The three rows of a create are `.global()` writes with no transaction across them, so a create that began before the mark can write a place, a body or a link after a scan of the first drain, and if its process then dies, nothing runs its back-out. What holds that is a deadline fence (`chat/lib/snapshot-lease.ts`), anchored on the mark, which is durable: the create takes `deadline = Date.now() + SNAPSHOT_CREATE_LEASE_MS` (60 s) BEFORE its draft reads the marker, checks the wall clock against it before each of its inserts (the place in `claimMakerSlot`, the body, the link) and, past it, backs out what it wrote and answers `SNAPSHOT_BUSY` (no new message); a create that saw no mark started before the mark was written, so its deadline is no later than the mark's time plus the lease. The erasure step `snapshotCreatesInFlight` (`gdpr/steps/deletion-steps.ts`) reads the earliest erasing mark of the account and returns that time plus the lease plus `SNAPSHOT_ERASE_MARGIN_MS` (60 s: clock skew between shards, and the lag between a mark's invocation start and its commit); the workflow sleeps a minute at a time (at most four rounds, then the workflow throws, as the pin-write wait does) until it is null, and only then runs `delete-user-snapshots-final`. From there no create that saw no mark can still write, so every row it wrote, whether or not it lived to look again or back out, is in a table the drain reads and carries the erased account's id (`createdBy`, `ownerId`), which is how the drain finds it; nothing in a row needs to be recorded for the cleanup, and a create that dies at any point (after its place, its body or its link) leaves rows the drain takes. The wait is nearly always already over (the mark went up before the two-minute `erase-pins-grace` and every step between), so it costs a read, not time. It does not rest on that grace any more. **What remains**: a single `.global()` statement that stalls for longer than the margin between a create's last look at its deadline and its commit, and a clock that runs more than the margin apart between the shard that wrote the mark and the Worker that runs the create; such a row is reached by the expiry sweep (`sweepExpiredSnapshots`, by `expiresAt` whoever owns it), 30 days at most, as a row of a failed back-out always was. A create a back-out of which fails (the delete throws) after a write before its deadline leaves the same rows, which the drain takes. The back-out never replaces the create's own error (a lapsed deadline stays the retryable `SNAPSHOT_BUSY`): with no link written, the body and the place are deleted each in its own try, so a failed body delete does not keep the place; with a link written, the ordered removal (`deleteSnapshotRows`, link last) stops at its first failure and leaves the link for a revoke or the sweep. A failed back-out logs counts only (`chatLogger`, no id, no token). The erasure's drain steps stay within the 50-statement budget, a page at a time (`SNAPSHOT_REMOVAL_BATCH` links, then pages of bodies and places; pinned on a set of three pages). The export holds the maker's places beside their links (`collectSnapshotPlaces`), a place a create claimed and never used among them, metadata only.

- A guest's merge moves both rows by owner and maker: the links by their own step (`mergeSnapshotLinksPage`, below), and `chatSnapshotBodies` for a body whose link was never written by the table loop (`GLOBAL_USER_COLUMNS`, a few a call as large rows), so the new account's erasure and sweep reach them. A link moves WITH its body in the same step (`moveSnapshotBody`, link first), and the table of bodies is walked after every other (`MOVED_LAST`), so a link and its body belong to the same account at every point but the two statements between them: the new account's erasure removes both through the link's `bodyId`, the guest's removes the pairs not yet moved, and neither leaves a live link with no content, even in the two statements between a link's patch and its body's: a step that stops there leaves the link moved and the body with the guest, the next run moves the body, and a guest erasure that lands first does not delete it, since its orphan-body pass looks for a link by the body's id and `expiresAt` (`chat/gdpr.ts#eraseChatSnapshotsBatch`; a link and its body are written with one expiry and nothing changes either) and hands the body to that link's owner and maker (each only where the body still names the erased account, so a maker another account's merge has moved since is not written back), deleting only a body no link names. **The new account is never left above the caps** (`chat/lib/snapshot-merge.ts#mergeSnapshotLinksPage`, its own step in `reassignGlobalRows` ahead of the table loop, which skips `chatSnapshots`: `GLOBAL_USER_COLUMNS.chatSnapshots` is `[]`). The guest's links are read in one statement (`SNAPSHOT_MERGE_READ`, expired ones too) and the live ones, newest first (`createdAt`, then id), each either move or are revoked, so the account holds at most 50 live links as chat owner and 50 as maker, the newest ones: a link that needs a cap with no room left is revoked through `deleteSnapshotRows` (body, place, link last), and one that fits moves with its place and its body. Expired links count against nothing and move as they are. The owner cap is COUNTED (one read of the account's live links as owner, spent a link at a time: every create on the account's chats and the merge run on the account's shard one at a time). The maker cap is HELD: the link's place is moved under the account (`adoptMakerSlot`: the guest's place row is patched to the account's lowest free place of its range, through the same unique `(createdBy, slot)` index and the same range rule as a claim, one round, `claimedAt` stamped anew), BEFORE the link's own patch, so a create of the account on another shard that takes the place first leaves the move `busy` (the call ends, the next one decides the link again) or, with no place left, `full` (revoked); a link with no place of the guest's own claims a new one in one round (`claimMakerSlotOnce`). A link a call moved with its place but not yet itself (the call stopped between them) is found again by the next one: its place already names the account, so nothing is placed twice. Every call decides from what it reads, so a repeated, interrupted or raced call needs no state of its own (pinned by `chat/snapshot-merge.test.ts`: at, under and over the cap, expired links, owner-only and maker-only links, a failure at each write, a create taking the place, a create filling the room between two calls). A call spends the worst case of each link against its budget (a link the guest made: 13 statements, the claim of a new place included; a revoke: 6), so a guest with many links is merged over several calls; the revoked count is logged, never whose links they were. A new `.global()` row that names a link must be moved or removed here and in `deleteSnapshotRows`.

- **Places no link names** (`chat/lib/snapshot-slots.ts#reclaimOrphanSlotsPage`, run daily by `sweepOrphanSnapshotSlots` in pages of `SNAPSHOT_ORPHAN_PAGE`, each page its own run with the cursor in its arguments, as `sweepOrphanedEraseMarkers` chains): a place a create claimed and never used (it died before its link) and one a build that does not know places leaves when it removes the link (a rollback) would lapse only with its expiry, up to 30 days. A live place (the lapsed are `sweepExpiredSnapshots`'s) is taken only when no link names it by `slotId` (the `by_slotId` index: whoever made the link, so a link a merge moved is found whether its place is under the guest or the account) AND its `claimedAt` is older than the create's writer deadline plus the erasure's margin (`SNAPSHOT_ORPHAN_GRACE_MS`, `snapshot-lease.ts`: 120 s), so a create still inside its deadline never loses its place; a merge stamps `claimedAt` anew when it moves a place, so a place waiting for its link is inside the grace. A page is 2 reads and at most 20 deletes (42 of the 50 statements). No schema field: the deadline is the one the create already carries.

- **Cap repair** (`chat/lib/snapshot-cap-repair.ts`, run as `repairSnapshotMakerCaps`, started once from the first page of the daily `sweepOrphanSnapshotSlots` and chaining itself by cursor; no new cron): a placed link cannot exceed range 0..49 (the unique index), so the only way a maker reaches 51 live links is a placeless one a build from before places inserted whose create died before its recount. A page is `SNAPSHOT_REPAIR_PAGE` placeless links (`slotId` unset; the cursor's query carries no time, expiry and age are filtered in memory), then per maker one read of their live links. Only SETTLED links count (made longer ago than `SNAPSHOT_ORPHAN_GRACE_MS`): a younger link may belong to a create that is still about to recount, and counting it would revoke an old link of a maker who did nothing wrong. A maker with fewer settled links than the cap is never touched (a placeless link below it costs nothing and lapses with its expiry). At or above it: the surplus is revoked first, the newest 50 kept and the oldest removed by the guest merge's order (`newestFirst`, through `deleteSnapshotRows`: body, place, link last), whether or not the oldest holds a place; then each placeless link left is given the lowest free place (`claimMakerSlotForLink`, one round of `placeMakerSlot` that leaves the link itself out of both counts, or it would answer `full` at the cap) and its `slotId` patched; a link already gone or placed is skipped, a claim that answers `full` or `busy` leaves the link for the next day. Each step is charged its worst case against `SNAPSHOT_REPAIR_BUDGET` (44 of an invocation's 50 `.global()` statements, as the removal batch); a call that ends on the budget after writing something owes the SAME page, one that wrote nothing moves on, so a chain always ends. A place claimed for a link that is revoked before its patch is a place no link names: the orphan reclaim takes it after its grace. Every decision is made from what is read, so a repeated or cut-off call finishes the job and a create running at the same time is safe (places come from the unique index, a young link is never looked at). One read of a maker's links is at most twice the cap: a maker above that is trimmed over several calls.

## A teammate's message into the owner's running reply

A teammate with write access proposes it (`proposeSteer`); it is held on the run's `persistentStreams` row, where the
owner accepts or vetoes it; the run takes it at a step boundary.

**Why it is not the run user's steer.** The owner's run holds the owner's tools, keys and answers, so a teammate's text
is untrusted input there. It gets its own states, its own caps (so it cannot use up the owner's) and a namespaced id.
It is `held`, never `queued`: `takeQueuedSteers` takes every queued entry, including in an older build during a rollout.

**Why an action.** The sender's sensitive terms are stored on the sender's shard, which a mutation cannot read, and
`insertSteerRow` answers `null` for an author it cannot mask. So the text is masked before it is stored (before it is
tidied, or a term holding a double space or a joiner would not match), and the owner reads the label. It is also
content-checked: the gateway filters every user message of every model call, so a flagged one in the chat would fail
the owner's later replies. Nothing is masked or checked before the preflight query has authorized the call.

**Only a run that says so.** `userId` does not prove a run is the owner's: a tool-approval continuation is created under
the owner's id whoever's turn it continues. So a proposal is held only for a stream with `openToTeammates`, which the
run sets for the owner's own turn: started by them, not by an API key or an impersonating session. The take also needs
the run to say it latches and the epoch it holds, so an older build or a replaced worker takes nothing.

**When it is due.** The owner pressed accept, or confirmed seeing it again after their window ended and recently
(`ackedAt >= seenAt + windowMs`). One confirmation when the chip appeared is never enough: the owner may have left.
The sender is told what is left of that window while it runs (`steersOfSender`), so they learn that the owner is looking.

**The latch.** It closes with the take, in one transaction with the row, and never opens again for that reply. Tools are
wrapped (`toolsUnderLatch`) because permissions are resolved when tools are built, while a message arrives between two
steps. A delegated run's `auto` tools would ask nobody, so delegation is refused outright rather than asked. The row is
guest text with a reserved id, so later turns read it as untrusted, a regeneration from it starts latched, and it is
never mined; nothing of the reply is, since the reply and its tool steps were shaped by it. An owner steer delivered
after it carries the same mark. A goal is refused: its next round would be a new, unlatched run.

**What stays open to the teammate.** They can ask the reply to repeat what is already in the run's context
(instructions, project context, retrieved knowledge, earlier results): only the owner reading their text stops that.
Later turns read the row as history, as they read a teammate's ordinary message.

**Erasure, export, rollback.** Holding a message records the owner shard in `startClaimRoutes`, and the sender's account
erasure removes their waiting entries from its live replies; ids on ended replies go when the stream is purged. A message
still waiting is in the data export of both (`gdpr/steps.ts#collectHeldMessages`): the owner's as they are shown it, the
sender's read by the same route with their own terms put back. A build from before the held states keeps `held` on an
entry it strips, so roll back no further than the first build that knows them. That build does not latch: while a latched
reply waits on an approval, or its messages may be regenerated, roll back no further than the first build that does.

## Deleting old archived chats

Off unless the person, for their own chats, or an organization's owner, for that organization's chats, chose 30, 90 or 365 days.

**The window** (`retentionWindowOf`). Each side is `days`, `off` or `unreadable`. The shorter of two windows wins. `unreadable` on either side
stops both, the person's own window included: a policy that cannot be read may say "never", and nobody would know. A person who left the
organization is under its policy no longer. A window carries `since`, the time it was last changed.

**Due** (`isRetentionDue`). Archived and untouched for the whole window, counted from the latest of the archive time, a message, a reply and a
rename or move (`quietSince`). Any activity therefore starts the window again.

**The notice** (`noticeState`). One `archivedChatRetention` row a chat says it was announced, and when. It is `ready` after 7 days, and `void`
when the chat was touched since, when the window changed after it (`noticeAt < since`, also to a shorter one or by an organization), when the
chat is no longer due, or after 21 days, because the inbox drops its rows after 30 and the person may never have seen it. A void notice is
thrown away and the chat needs a new one, with a new week. Turning the setting off therefore stops what was already announced, at once.

**What keeps a chat** (`rowKeepsThread`, `keptHere`, `keptByOthers`; every line is a row of `KEEPERS` in the fixture). Beyond the pinned,
waiting, running, shared, task and pull request cases, it also keeps a chat in a pinned project (auto-archive leaves those alone too), the
chat of a messenger conversation, a chat anyone can open by its public link or a snapshot link that still works, a chat with an open guest
link or a guest's note, and a sub-agent's own chat while its parent is there.

**A guest's sign-up** (`lib/account-merge.ts`) moves neither the guest's window (the account keeps its own `userSettings` row) nor a notice the
guest got (an `announced` row is dropped): the account's own choice and a notice of its own come first. A chat the guest kept stays kept.

**Row-level security hides invites and grants from a chat's own owner**, so a guarded read of them answers "not shared". These reads, and the
policy of an organization the person is not in at the moment, go through `systemDb`; only the decision leaves the file.

**An organization owner sees a number**, never a title or which member: `previewOrganizationArchivedRetention` asks each member's shard and adds
up. It counts fixed groups of 20 members or more, named by a page number and never by a member's id, because an owner who could choose where a
group starts could count one member alone. It says when somebody could not be counted.

**The sweep** (`archive-retention-sweep.ts`) runs in the shard's housekeeping and has two steps that never meet in one transaction. Once a day it
announces: one notice with a number, and in the same transaction one `announced` row a chat (200 at most), so a notice that was not written
leaves nothing to delete. It first asks whether the person or one of their organizations has a window at all, so everybody else's archive is
never read. And once an hour it hands chats whose week is over to a job each, 20 at most, the ones tried longest ago first.

**The deleting mutation** (`deleteAnnouncedChat`) trusts nothing the sweep saw. It reads the `.global()` rows first (shares, project, policy,
membership), then this shard's (setting, chat, notice, everything in `keptHere`), and starts the delete in that same transaction through
`beginThreadDelete`, the first page of the delete every other path uses. A pin, a message or the setting switched off in between wins. A reason
to keep the chat removes its row, so it needs a new notice and a new week. An error takes everything back.

A shard with no activity for 30 days gets no housekeeping (`HOUSEKEEPING_HORIZON_MS`), so the chats of a person who stays away are not deleted
until they are back; by then the notice is void and a new one comes first.

## Follow-up suggestion request lease

The rules are in `backend/lunora/chat/AGENTS.md`; the code is `backend/lunora/agent/followup-suggestions.ts`.

**A claim, not a field of the chat's row.** A write to that row re-runs every live query that read it; a write to
`idempotencyClaims` re-runs none. Check and take are one mutation, and every guard reads the claim in its own mutation
on the same shard, so a guard either sees the claim or lands first and the dispatch is refused.

**Release and expiry.** The claim's `result` is the request id. `endFollowupDispatch` releases it once the request has
settled, and only when both `claimedAt` and that id still match, so a late release never frees a later request's claim.
A job that dies releases nothing: the claim lapses after `FOLLOWUP_DISPATCH_TTL_MS`, and the model call is cut off at
half of that, so no call outlives the guard. The grant-removal hold (`followupRevoke`) is the other way round: a lease
on the chat's row, which the dispatch reads in the transaction that takes its claim.

**The row field still read (`followupDispatch`).** A version from before the claim wrote the lease there, and an account
merge still does: a claim is not moved with a guest's rows, so the copy reader and the clear reader
(`lib/account-merge.ts`, `withLiveRequestLeases`) put a live claim onto the chat they send. They look up the claim of
each chat on the page; a scan of the scope would stop at one batch and miss a lease behind other chats' claims. Drop the
row read and the column once no older version runs (one lease lifetime after the release with the claim has reached
every instance) and the merge no longer carries it.

## Waiting-chat details

From `backend/lunora/chat/AGENTS.md`, word for word (the sentences that lost a part or all of themselves there):

- A question whose text holds a sensitive-term placeholder has none.

- Account erasure covers the table (`chat/gdpr.ts`); the data export does not read it.

- `commandWaits` counts the chats that wait only for a background command (`threads.inputNeededUntil`): they have no request, so they are counted for the dock badge and not listed.

## Copy of a shared chat

From `backend/lunora/chat/AGENTS.md`, word for word (the sentences that lost a part or all of themselves there):

- No credits. The harness is one database, so the two-shard hop is not covered by tests.

- `readCopySource` runs on the OWNER's shard behind `resolveThreadReadAccess` (a route says where a chat lives, never who may read it; read `primary`, since the answer authorises a write) and reads the active path once, the displayed leaf too under the same byte meter (`resolveLeafRowBounded`, never `resolveLeafRow`): a frozen snapshot, refused past `COPY_MAX_ROWS` rows or `COPY_MAX_BYTES` UTF-8 bytes, never cut.

## Servers turned off for one chat

From `backend/lunora/chat/AGENTS.md`, word for word (the sentences that lost a part or all of themselves there):

- The web writes only `connector:` entries (the card's button and the composer's connected-apps rows); the MCP-app proxy reads it with the thread on the owner's shard (`threadModeForApp`, `disabledServers`: the chat's list and its lead's, a collaborator held to it too) and ANDs it into the project's keep test BEFORE the sign-in is read, so a server left out gets a 403 and no token renewed; a failed read refuses (503 for the saved servers, 403 when the chat's own read fails), and a call naming no chat, and `/mcp/resource`, are not narrowed.

## Ask-user

From `backend/lunora/chat/AGENTS.md`, word for word (the sentences that lost a part or all of themselves there):

- The prompt says the child may ask only when the tool survived its allowlist (`systemWhenAsking`).

- A child of a task, a trigger, an eval, a messenger reply or an outside agent still pauses on its `ask` tools but never gets `askUser` (nobody reads it, and a week-long question would hold its task's later rounds, `chainWaitProblem`); workers drop it too.

- keep `needsApproval: true` hard-coded; answer only via `chat_ask_user.answerAskUser` (`respondToToolApproval` must refuse it); a headless run drops it (`BUILTIN_TOOLS_NEEDING_A_PERSON`) EXCEPT a one-shot sub-agent child of a chain the owner's OWN CHAT TURN started (`headlessCanAsk` AND `headlessMayQuestion`, from `chainMayAskQuestions`: no task/trigger/eval `chainSource` and a `lead` dispatch origin, at any depth, read from the claim at a start and from the snapshot's `chainSource` and `dispatchOrigin` at a resume): there `askUser` ALONE resolves to `ask` (never `auto`; `off`, the cap and the allowlist still win; merge, secret and saved-login stay off), a question-only pause records `awaitingInput: "question"`, and the owner answers on the CHILD's thread, from the parent's card too (`answeredQuestion` in `resumeClaimedRun` ends the child's own question; no files from the parent's card).
