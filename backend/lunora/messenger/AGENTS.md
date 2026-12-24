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
  **Chat commands** (`lib/chat-commands.ts`, `respond.ts#answerChatCommand`): `/help` and `/status` follow `/memory`'s path (after the
  rate limits, no thread row, no model run) but need no digest, so `/help` goes to the paired contact in any chat and `/status` only
  in the paired one-to-one chat. The slash is required except on Slack and Teams (they keep it for their own commands) and Discord (an application
  command arrives as its bare name; a typed Discord message cannot show `/status`, so it gets a notice). An unknown `/word` and one with trailing text go to the model; `/status` reads the connection row, never `resolveReplyTools`, which charges a round. The webhook only hands the
  command and what the platform said of the chat to `sendChatCommandReply`; the action decides the text (help, status, or the notice that
  says where `/status` works) from the connection as it reads it, and reads it again after the bot keys, so a pairing reset in between
  sends nothing (`sendFixedText`'s `stillValid`, shared with `/memory`). `findOrCreateMessengerThread` moves an existing chat thread to
  the connection its message arrived on, since a reply reads its tool setting from the thread's connection. A Discord application
  command is answered with an ephemeral "Working on it." (type 4), the reply being a separate bot message.
  `/stop` (`stopMessengerChat`, run in the webhook like `/new`: same pairing recheck at the write, answer scheduled in the transaction with the retry, a locked chat unanswered, never creates a thread) asks the reply being written to stop. The reply action takes a marker (`MESSENGER_RUN_SCOPE`, one a thread, `MESSENGER_RUN_TTL_MS`) just before the model is called and releases it in a `finally` (a failed release is logged, never fatal); the stop is a claim whose key names the run (`<thread>:<claimedAt>`) or, when the reply has not started, the message it answers (`<thread>:before:<id>`), so it never reaches a later reply. `shouldStop` and one more read before the send suppress the reply; a stopped run that throws is not told as an error. A marker another run holds is not waited for: that reply still runs. NO abort signal: the model call in flight is still charged and its row stays in the thread's history. A crashed run's marker is read as live until its TTL.
  **Telegram command menu**: pairing (`just_paired`, Telegram only) schedules `respond.ts#setCommandMenu` (best effort: a failed schedule or call is logged, never retried, never fails the pairing), which re-reads the pairing before and after the bot keys and calls `setMyCommands` with a `chat` scope for the paired chat, never the bot's default list (a BYOK bot may carry the owner's own commands). The list is `TELEGRAM_MENU_COMMANDS`: keep it in step with `HELP_TEXT`.
  `/new` is the web `/clear` (`resetMessengerChat` over `chat/lib/clear-context-row.ts#clearContextRowHandler`: same gates, one reset row, claimed by the inbound
  message so a repeat writes none) for the chat's thread, from any chat. It runs in the WEBHOOK; the mutation reads the pairing again AT the write (a pairing reset since
  the webhook looked answers nothing), and schedules the answer in the same transaction (`runAfterOnShard`, retried; the action rethrows a failed or refused `/new` send, not a `/help` one, so a timeout can send the answer twice).
  A message of the chat saved after the command arrived (`receivedAt`) refuses it (`overtaken`): a reset then would leave that turn behind the divider.
  It never creates a thread ("Nothing to clear."), and finds the live one past any number of deleted ones; on Slack the thread is the unit (`slack:<channel>:<threadTs>`). A locked chat gets no answer, a running
  reply never turns that into a wait notice; a reply still running (its pending row is saved before the model is called, which `/clear`'s own check cannot see) or a prompt with no reply, even a failed one, is told to wait;
  a refusal `/clear` is not known to make is thrown, and the owner told it failed; the reply's context builder reads the reset like a web turn's (`reset-context.test.ts` runs it with a messenger reply's arguments).
  A finished messenger row is saved `success`: the builder reads only `success` rows, and `completed` made every user message invisible to the model.
  `threadRecentMedia` reads the newest 100 `success` rows (both `tool` values), as the builder does, and stops at the reset.
- **Delivery of a finished run** (`outbound.ts`, `delivery-target.ts`, `notifications/messenger-delivery.ts`; reasoning and
  the platform table in `docs/agents/messenger-delivery.md`): a routine or task names one of the owner's own connections
  (`deliverTo`) and gets ONE generic text and a link per finished run, to that connection's paired chat only, only while
  `direct` is true and the platform is Telegram or Slack. Never a result or chat text; a locked, passcode, deleted or
  archived chat's run is never named. Before every attempt, retries included, the action re-reads the routine or task's
  CURRENT `deliverTo` and the owner's erasure state (`readDeliveryTarget`), then the connection before and after the keys;
  any change sends nothing. Failures are logged by a fixed reason, never the token or the platform's words; one retry for a
  rate limit, a 5xx or a read that failed before the send; a timeout is final (the platform may already have the message). The mutation claims the run (`claimFence`), applies a per-owner cap and schedules; a schedule
  that throws gives the claim back. A routine's run remembers at its FIRST settlement what it owes (`deliverTo`,
  `deliveryQueued`), so a redelivery neither follows a later setting nor sends twice. Text goes to Slack escaped, `mrkdwn`
  off; Telegram counts only `ok: true`; an unreadable answer body is a final failure, not a retry and not a refusal: the message may have been taken. The text is composed from the thread
  lock read just before the send (a narrower window, not a closed one). A task round settles once, so its announcement is dropped
  when its schedule fails; a routine's run keeps it owed. The cap is looked at (`getRemaining`) before the run is claimed and its unit spent only AFTER the schedule, so a failed schedule
  or limiter leaves no charge and gives the claim back, and a unit that cannot be taken afterwards is only logged. A read that fails before the send (the
  setting, the connection, the keys, the thread lock) is the fixed reason `read_failed` and takes the one bounded retry; its text is never logged.
  A direct message in the paired chat marks the connection `direct` (`markConnectionDirect`) once the sender is verified, before the
  rate limits and a `/memory`. The send is scheduled with `runAfterOnShard` on the OWNER's shard, so every read in
  the action (setting, connection, keys, erasure state) runs where those rows live. Unpairing or deleting a connection clears
  every `deliverTo` naming it (`by_deliverTo` index) in batches bounded by rows and bytes (`clearWithinBudget`): the first runs
  in the mutation, the rest in `clearConnectionDelivery`, scheduled on the owner's shard with a retry policy. Until the last
  one is done an unpaired connection carries `deliveryClearing`: not deliverable, `pairConnection` refuses it, and
  `regeneratePairingCode` answers CONFLICT while a chain of jobs is alive (a one-hour claim); a marker with no live chain is restarted by the
  owner's next unpairing or pairing attempt, or by the shard sweep `resumeDeliveryClearing`, which only schedules (one job a connection,
  none beside a live chain) and finds a deleted connection's leftover settings through its `messengerClearings` record, least recently
  looked at first (`attemptedAt`). `deliveryClearingEpisode` is when
  the unpairing began and every job carries it: a job clears an existing connection only while it still holds that episode (a stale job
  clears nothing); a deleted connection's references are cleared regardless. Only a recurring task no coding agent works can announce; `updateTask` drops the
  setting from one that stops being.
