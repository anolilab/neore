# Messenger delivery: a finished run announced in the owner's own chat

Rules live in `backend/lunora/messenger/AGENTS.md`; this is the reasoning and the platform facts behind them.

## What leaves, and where it goes

- A routine or task with `deliverTo` set (one of the owner's own connections) sends ONE message when a run finishes with
  a result and a chat: `"<routine name>" has a result.` and an absolute link to the chat. Never the result, never chat
  text, never a title of the chat. The name is the routine's own, and is left out (`A run has a result.`) whenever the
  run's chat is locked, passcode-protected, deleted, archived or unreadable (`readThreadLockState`). The lock is read when the
  text is composed, which is after the last pairing check and just before the send. That narrows the window; it cannot close
  it, because nothing holds the chat across the send, so a lock committed after that read still gets the name out.
- The destination is only the chat the connection was paired in, and only while that chat is one-to-one. `direct` on the
  connection is learned from the pairing message, or from a later one-to-one message in the paired chat (any, a `/memory`
  included: learned once the sender is verified, before the rate limits and before that command returns, so a message they
  refuse still counts: `markConnectionDirect`). Absent means not known. A Telegram or Slack
  connection paired before this field existed becomes deliverable once its owner writes to the bot in a direct chat. A
  Discord connection never does: Discord is not supported (see the table below, and `DELIVERY_PLATFORMS`).
- The routine's name is cut to 80 CODE POINTS, never UTF-16 units, so the message never ends in half of an emoji.
- The text is English. `userSettings.language` is the AI-reply language, not the app's, so it is not used here.
- Off by default; the setting is its own mutation per module (`setTriggerDelivery`, `setTaskDelivery`), not a field of
  `updateTask`, which replaces the whole definition.

## Sending

- `queueMessengerDelivery` runs in the mutation that settles the run: it checks the owner's own deliverable connection,
  claims the run (`claimFence`, scope `messenger-delivery`), applies the per-owner cap (`messenger/delivery`, 30 an hour),
  and schedules the action. A redelivered settle claims the same key and sends nothing; a schedule that throws releases the
  claim, so a redelivery can try again. So does a limiter that could not answer (`limiterFailed`, a storage failure): only a
  reached cap keeps the claim and closes the run. The cap is looked at (`getRemaining`, which spends nothing) before the claim and its unit
  is spent only after the send is scheduled, so no failure (the scheduler's, or a refund's) can leave a charge for a run that
  was never queued, and a redelivery is not charged twice. A unit the limiter cannot take after the schedule is logged and
  ignored: at worst one more announcement fits the hour.
- A routine's run records at its first settlement the connection it owes (`triggerExecutions.deliverTo`) and whether it was
  scheduled (`deliveryQueued`). A redelivered settlement retries only an unscheduled one, to that connection: not one
  enabled after the run, and not a second one once the 7-day claim has expired. Task rounds settle once (`completeRound`
  ignores a redelivery), so a task has no such record: **a task's announcement is dropped when its schedule fails**
  (a scheduler outage, rare), not retried. A retry would need a sweep over unsent rounds; the announcement is a courtesy, not
  the result, which stays in the app.
- `announceRun` (the action) first reads the routine or task's current `deliverTo` and the owner's erasure state
  (`readDeliveryTarget`) and sends nothing unless it still names the scheduled connection, then the connection, the bot
  token (existing decrypted-keys query) and the connection again, and sends only when owner, platform, contact and chat
  still match what was scheduled. This runs on every attempt, a delayed retry included. A read that fails on the way (the setting,
  the connection, the keys, the thread lock) is the outcome `read_failed`, retried once like a transient send failure, and its
  exception text is never logged (it can carry a URL or a credential); a read that says the setting or pairing changed is a
  final refusal, never retried. Plain text only; Slack gets the
  text escaped (`&`, `<`, `>`) with `mrkdwn` off, so a routine's name cannot become a link or a mention. A failure to READ an
  answer's body (a timeout, a reset) is final, like a failure to get one: the platform may already have the message, and no key makes a
  second POST safe. An answer that says it was refused is final too.
- A failure is logged by a fixed reason (`http_429`, `timeout`, `rejected`, ...) and nothing else: Telegram's URL carries
  the token and a platform's answer can quote the request. Only a rate limit or a 5xx (the platform says it did not take the message) or a failed read before the send is retried, once,
  after 30 s; the action never throws once a send was attempted.
- The send is scheduled with `runAfterOnShard` on the owner's shard. A scheduler call from a user shard already defaults to
  that shard (`lib/shard-scheduler.ts`), and the settle mutations read the owner's own routine or task, so they run there;
  the shard is named anyway, so the action's reads of the setting, the connection, the keys and the erasure state never
  depend on ambient context. The tests cover this at the dispatch call (the harness is one database for every shard).
- Unpairing (`regeneratePairingCode`) and deleting a connection clear every `deliverTo` that names it, found by the
  `by_deliverTo` index on routines and tasks. One transaction cannot hold an owner's every routine (a row can carry several
  MB of prompt text), so each batch reads ONE row at a time and stops at `CLEAR_MAX_ROWS` rows or `CLEAR_MAX_BYTES` read and
  written (counted in bytes, each row twice: a patch reads the row and writes it back), whichever comes first. The budget is a parameter
  (`ClearBudget`, the real constants by default), so a test exercises the byte-bounded logic with a few KB of rows and a small
  budget, not tens of MB. The first batch runs in the unpair or delete; the rest runs in `clearConnectionDelivery`, scheduled on the owner's
  shard with `CLEARING_RETRY`, so a batch that fails rolls back and is run again. Until the last batch is done an
  unpaired connection carries `deliveryClearing`: it is not deliverable, a pairing code cannot be redeemed against it and a
  second unpairing answers CONFLICT while a chain of jobs is alive, so a new contact can never inherit a setting. `deliveryClearingEpisode` holds when that
  unpairing began, which names the clearing episode, and every job carries it: a job clears an existing connection only while the connection
  still holds that marker (checked in the same transaction, before any row is touched), so a job that outlived its episode
  (the sweep finished it, the owner paired again and chose the connection once more) clears nothing. A deleted connection has no
  marker and no episode, so its references are cleared whatever else has happened. Its row is gone, so a small record
  (`messengerClearings`: the connection id and its owner, nothing else, erased with the account) is kept until both sets of
  settings are empty, and it is what the sweep finds if the job gave up; a delete that finishes in its own batch leaves none.
  The sweep only SCHEDULES, one job a connection (a transaction is metered as a whole, so clearing several in one would add
  their budgets up), and not for a connection whose chain is alive: the unpair or delete takes a claim for an hour, past the
  whole backoff of `CLEARING_RETRY`, and the chain releases it with its last batch. A clearing job that used up its retries
  would leave the marker on for good, so the shard's housekeeping (`resumeDeliveryClearing`, in `shardSweeps()`) runs the batches
  again for every connection still marked, and lifts the marker only with the last one. The sweep alone is not enough for an owner
  inactive past the 30-day horizon, which housekeeping no longer visits, so the owner's own next attempt restarts a stale
  clearing too: an unpairing finding the marker with no live chain (its claim lapsed) is not turned away but starts the clearing
  again as a new episode, and a pairing attempt does the same in the same episode and is itself still refused. Only a live chain
  answers CONFLICT (a thrown error would roll back what a refused request scheduled). The sweep reads the deleted connections'
  records least recently looked at first (`attemptedAt`, stamped as it goes), so records that are skipped or keep failing cannot
  starve those behind them. A deleted connection needs no marker:
  its id is never reused, and a setting left naming it is refused at queue time and at send time. An account's erasure
  deletes its triggers and tasks with the setting.
- A task can announce only while it is recurring and no coding agent works it (what the form offers): `setTaskDelivery`
  refuses any other with `BAD_REQUEST`, and `updateTask` drops the setting from one that stops being eligible. The form keeps
  the control visible while a destination is set, so it can be seen and cleared.
- Not done: a pairing generation on the connection. The clearing above covers every setting; the one case left is a run
  that settled but was not yet scheduled, redelivered after its connection was re-paired to a new contact.

## What each platform allows (read 2026-12-06)

| Platform | Bot-initiated message to the paired chat | Rate limit | Source |
| --- | --- | --- | --- |
| Telegram | Allowed once the person has contacted the bot: "The user must have contacted your bot first." No time window. Pairing is that contact. | One chat: avoid more than 1 message a second; bulk about 30 a second | core.telegram.org/bots/tutorial, /bots/faq |
| Slack | `chat.postMessage` takes a DM channel; "a direct message conversation will be opened if it isn't open already"; `channel_not_found` if the app lacks permission. Scope `chat:write`. | About 1 message a second per channel (special tier) | docs.slack.dev/reference/methods/chat.postMessage |
| Discord | Excluded: the documentation says "DMs should generally be initiated by a user action" and names no rule for posting into an existing DM later. | 50 requests a second global, per-route from headers | docs.discord.com/developers/resources/user, /topics/rate-limits |
| WhatsApp | Out of scope: needs templates outside its 24 h service window. | | |

A platform whose rule cannot be confirmed from its documentation is excluded, not guessed.
