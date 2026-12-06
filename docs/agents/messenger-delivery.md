# Messenger delivery: a finished run announced in the owner's own chat

Rules live in `backend/lunora/messenger/AGENTS.md`; this is the reasoning and the platform facts behind them.

## What leaves, and where it goes

- A routine or task with `deliverTo` set (one of the owner's own connections) sends ONE message when a run finishes with
  a result and a chat: `"<routine name>" has a result.` and an absolute link to the chat. Never the result, never chat
  text, never a title of the chat. The name is the routine's own, and is left out (`A run has a result.`) whenever the
  run's chat is locked, passcode-protected, deleted, archived or unreadable (`readThreadLockState`, read at send time).
- The destination is only the chat the connection was paired in, and only while that chat is one-to-one. `direct` on the
  connection is learned from the pairing message, or a later one from the paired chat; absent means not known, so a
  connection paired before this field existed, and every Discord one (a gateway message never says), stays undeliverable
  until its owner writes to the bot in a direct chat again.
- The text is English. `userSettings.language` is the AI-reply language, not the app's, so it is not used here.
- Off by default; the setting is its own mutation per module (`setTriggerDelivery`, `setTaskDelivery`), not a field of
  `updateTask`, which replaces the whole definition.

## Sending

- `queueMessengerDelivery` runs in the mutation that settles the run: it checks the owner's own deliverable connection,
  claims the run (`claimOnce`, scope `messenger-delivery`), applies the per-owner cap (`messenger/delivery`, 30 an hour),
  and schedules the action. A redelivered settle claims the same key and sends nothing.
- `announceRun` (the action) reads the connection, then the bot token (existing decrypted-keys query), then the connection
  again, and sends only when owner, platform, contact and chat still match what was scheduled. Plain text only.
- A failure is logged by a fixed reason (`http_429`, `timeout`, `rejected`, ...) and nothing else: Telegram's URL carries
  the token and a platform's answer can quote the request. Only a rate limit, a 5xx or a timeout is retried, once,
  after 30 s; the action never throws once a send was attempted.
- Unpairing (`regeneratePairingCode`) and deleting a connection clear every `deliverTo` that names it. An account's
  erasure deletes its triggers and tasks with the setting.

## What each platform allows (read 2026-12-06)

| Platform | Bot-initiated message to the paired chat | Rate limit | Source |
| --- | --- | --- | --- |
| Telegram | Allowed once the person has contacted the bot: "The user must have contacted your bot first." No time window. Pairing is that contact. | One chat: avoid more than 1 message a second; bulk about 30 a second | core.telegram.org/bots/tutorial, /bots/faq |
| Slack | `chat.postMessage` takes a DM channel; "a direct message conversation will be opened if it isn't open already"; `channel_not_found` if the app lacks permission. Scope `chat:write`. | About 1 message a second per channel (special tier) | docs.slack.dev/reference/methods/chat.postMessage |
| Discord | Excluded: the documentation says "DMs should generally be initiated by a user action" and names no rule for posting into an existing DM later. | 50 requests a second global, per-route from headers | docs.discord.com/developers/resources/user, /topics/rate-limits |
| WhatsApp | Out of scope: needs templates outside its 24 h service window. | | |

A platform whose rule cannot be confirmed from its documentation is excluded, not guessed.
