# MESSENGER — AGENT NOTES

## INVARIANTS

- **Messenger** — Telegram/Slack/Discord, per-connection webhooks at
  `/messenger/{platform}/{connectionId}`. **BYOK**: bot tokens live in
  `aiUserPreferences.messengerKeys` with the same `{ enabled, encryptedKey }`
  shape as provider keys — no global env vars.
  EVERY platform (plus WhatsApp, LINE, Feishu/Lark, Teams and WeChat beta)
  parses into `InboundMessage` and shares one pipeline
  (`messenger/webhooks.ts#acceptInbound`: freshness → claim-once dedupe →
  pairing → per-connection + per-sender rate limit); adapters keep only their
  signature check and parser. **The claim TTL (`MESSENGER_CLAIM_TTL_MS`, 25h)
  must outlast every adapter's freshness window** (WhatsApp's 24h service
  window, Telegram's 24h retention), or a replay lands after its claim expired
  yet still looks fresh. Feishu REQUIRES an Encrypt Key and WeChat accepts
  safe mode only — without them the platform signs nothing that covers the
  body.
  **Reply tools are opt-in per connection** (`messengerConnections.replyTools`,
  `messenger/lib/reply-tools.ts`): the allowed groups come only from the
  owner's connection row, never from the inbound text; `ask`-mode tools are
  dropped (nobody can approve in a messenger); one `chargeRound` per tool reply,
  5 steps max; the 24h/48h reply window is re-checked after the tool run.
  **Media is fetched by the reply action, never the webhook** (`messenger/media.ts`;
  every download through `lib/media.ts#fetchMedia` — per-platform host allowlist,
  a bot token never follows a redirect off-host, 20 MB, MIME allowlist). A media
  message is also SAVED there, so it is absent from the thread until the action
  runs. The reply model follows what the thread's recent rows carry (`chooseReplyModel`); audio reaches the model only
  as a transcript (`fileIds`, not a part — an audio part would fail most providers).
  Outbound media ships only when a reply's assistant rows carry file parts
  (`listReplyMedia`, owner-granted storage only) — so without reply tools
  (`tools: "none"`, the default) nothing ever attaches one.
  **`/memory`** (`lib/memory-command.ts`) is answered after the rate limits with a fixed digest
  (`respond.ts#sendMemoryDigest`, `memory/export-format.ts`): no thread row, no model run, and only in the chat
  the connection was paired in (`platformChatId`) and only when the adapter marks it one-to-one (`InboundMessage.direct`,
  absent = a group; a Discord gateway message is never one-to-one); anywhere else the owner gets a notice, never the
  digest. It shares the download's `memory/export` limit. The action re-reads the connection before it reads and again
  before it sends, and answers nothing if the pairing changed since the command was queued. A memory whose source chat
  is locked, in the trash or gone is left out of the digest (`readHiddenSourceThreads`), unlike the download.
- **Delivery of a finished run** (`outbound.ts`, `delivery-target.ts`, `notifications/messenger-delivery.ts`; reasoning and
  the platform table in `docs/agents/messenger-delivery.md`): a routine or task names one of the owner's own connections
  (`deliverTo`) and gets ONE generic text and a link per finished run, to that connection's paired chat only, only while
  `direct` is true and the platform is Telegram or Slack. Never a result or chat text; a locked, passcode, deleted or
  archived chat's run is never named. Before every attempt, retries included, the action re-reads the routine or task's
  CURRENT `deliverTo` and the owner's erasure state (`readDeliveryTarget`), then the connection before and after the keys;
  any change sends nothing. Failures are logged by a fixed reason, never the token or the platform's words; one retry for a
  rate limit, 5xx or timeout. The mutation claims the run (`claimFence`), applies a per-owner cap and schedules; a schedule
  that throws gives the claim back. A routine's run remembers at its FIRST settlement what it owes (`deliverTo`,
  `deliveryQueued`), so a redelivery neither follows a later setting nor sends twice. Text goes to Slack escaped, `mrkdwn`
  off; Telegram counts only `ok: true`; an unreadable answer body is a retry, not a refusal. The text is composed from the thread
  lock read just before the send (a narrower window, not a closed one). A task round settles once, so its announcement is dropped
  when its schedule fails; a routine's run keeps it owed. A limiter that fails (not a reached cap) gives the claim back; a schedule that fails gives back the claim AND the one cap unit
  it took (`createRatelimit(...).refund`), so a scheduler outage cannot spend the owner's cap. A read that fails before the send (the
  setting, the connection, the keys, the thread lock) is the fixed reason `read_failed` and takes the one bounded retry; its text is never logged.
  A direct message in the paired chat, `/memory` included, marks the connection `direct` (`markConnectionDirect`). The send is scheduled with `runAfterOnShard` on the OWNER's shard, so every read in
  the action (setting, connection, keys, erasure state) runs where those rows live. Unpairing or deleting a connection clears
  every `deliverTo` naming it (`by_deliverTo` index) in batches bounded by rows and bytes (`clearWithinBudget`): the first runs
  in the mutation, the rest in `clearConnectionDelivery`, scheduled on the owner's shard with a retry policy. Until the last
  one is done an unpaired connection carries `deliveryClearing`: not deliverable, `pairConnection` refuses it, and
  `regeneratePairingCode` answers CONFLICT; a job that gave up is resumed by the shard sweep `resumeDeliveryClearing`, which only schedules (one job a connection, none beside a live
  chain: a one-hour claim) and also finds a deleted connection's leftover settings through its `messengerClearings` record. `deliveryClearingEpisode` is when
  the unpairing began and every job carries it: a job clears an existing connection only while it still holds that episode (a stale job
  clears nothing); a deleted connection's references are cleared regardless. Only a recurring task no coding agent works can announce; `updateTask` drops the
  setting from one that stops being.
