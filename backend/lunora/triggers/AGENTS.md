# TRIGGERS — AGENT NOTES

## INVARIANTS

- **Triggers** — schedule (cron, 1-min polling), webhook (HMAC-SHA256 at
  `/triggers/webhook/{triggerId}`), event (watchers, below). Execution uses headless
  `generateText` with auto-continue; each run creates a new thread tagged with
  trigger metadata. A run reads memories but learns none (`learn: false`): its prompt is a payload or a saved instruction,
  never the owner's words in a chat.
  **Event triggers** (`triggers/events.ts`, sources in `triggers/event-sources/`) are a `triggers` row with
  `eventSource` (the condition: page, time or thread) and `eventState` (the baseline); `nextTriggerAt` is the
  NEXT CHECK, so the shard tick finds a watcher exactly as it finds a schedule. `dispatchDueEventTriggers`
  (tick, and `shardSweeps()` as backstop) leases a due watcher (moves `nextTriggerAt` out by 5 min) and
  schedules `runEventCheck`, an action because a page and a shared thread are outbound calls; no model is
  involved. The lease stamps `eventState.leasedAt`, which `recordEventCheck` clears: a watcher found due with the
  stamp still set had a check that never reported (it died, e.g. on the CPU limit), and that counts as a failed check
  the owner can fix — the third in a row pauses it (`failCheck`, shared with reported failures). `recordEventCheck`
  claims the occurrence (`claimOnce` on trigger + the source's fire key, TTL below the 5-min minimum interval) and
  does NOT enqueue: it records `eventState.pendingRun` and schedules `startEventRun`, which sends `executeTrigger`
  (`once`, job id from the firing) to the jobs queue and settles with `settleEventRun`. A refused send is retried
  with a doubling wait and, after `EVENT_RUN_MAX_ATTEMPTS`, given up (owner told). One firing waits at a time: an
  occurrence that fires while an earlier one is still pending is folded into it (`pendingRun.coalesced`) unless that
  one is past `EVENT_PENDING_RUN_HORIZON_MS`, when it is presumed dead and replaced. A one-shot (`time`) moment is
  switched OFF (`enabled: false`) once its own firing is consumed — `switchOffFiredMoment` when its run settles or is
  skipped as filtered, `switchOffConsumedMoment` when the run could not start or its queued delivery lapsed
  (the `onLapse` of `queueEventRun`), `settleEventRun` when the send is given up — each only for its own
  firing, so a manual run or an earlier arming cannot disarm it; `nextTriggerAt` is cleared on firing
  so it is not dispatched again meanwhile. Check failures
  use their own counter (`eventState.checkFailures`, same `advanceStreak` rule), not the run `failureStreak`.
  A page is fetched only through the SSRF-guarded `fetchWithTimeout` (redirects followed by hand, each hop
  re-checked), compared as visible text (never raw HTML), and its selector is a small subset (`page-extract.ts`:
  there is no DOM parser in the Worker; it is ONE forward pass, because a hostile page of unclosed tags made the
  earlier regex scan quadratic). A thread on another user's shard is scanned with `callOnShard` and access
  is re-read on every check. The excerpt reaches the run as `<event-data>` data, never as instructions.
- **Mail source** (`event-sources/connector.ts`, `connectors/gmail-feed.ts`; reasoning in
  [docs/agents/triggers-connector-events.md](../../../docs/agents/triggers-connector-events.md)): polls the owner's OWN Gmail
  connection (the grant is re-read every check; gone or refused after one forced refresh = a permanent failure that pauses at
  once with a notice, `EventCheckError.permanent`). The cursor is the set of message ids a COMPLETED run was given
  (`eventState.seen`); a firing holds its ids as `eventState.inFlight` and `settleConnectorHold` (from `updateExecution`, the
  give-up of `settleEventRun`, `switchOffConsumedMoment`) commits them, or lets them go on a failed run. No second firing starts
  while a hold stands. `seen` is pruned to what the inbox still shows, so a message archived and then restored within the search window is a
  new occurrence and is offered again (its earlier run is not undone); what a firing holds is only the mail its payload shows (the
  descriptions, escaped, must fit `MAX_INPUT_EXCERPT`), the rest waits unheld. The commit moves `checkedAt` so a check that read the old cursor is dropped. A tool error, a bad shape or a
  search past its budgets is a failed check, never "nothing new"; a refusal only the owner can cure (4xx, JSON-RPC protocol error) counts toward the pause (`refusedByGmail`), an outage backs off. A hold older than `CONNECTOR_HOLD_TTL_MS` is kept while its run waits for the queue, was taken by it and not started (`eventState.acceptedFiring`) or runs (`isEventRunOutstanding`, by `by_triggerId_firing`); switching the watcher back on keeps `seen` and the hold, and a delivery that finds the watcher off or paused lets go of its firing (`executeTrigger` → `switchOffConsumedMoment`); the release when the queue gives up invalidates stale checks like the commit (`withChecksInvalidated`). The run sees sender, subject and a short excerpt
  (redacted) only inside `<event-data>`, never the body, kept in the run log 28 days (not in `triggerExecutions.payload`: the firing carries `sensitive` to `createExecution`) and in the run's chat until the owner deletes it; event runs have `tools: "none"` and `botComputer` is for schedules only.

- **A webhook that starts an agent on the person's computer** (`computerAgent`; `computer-target.ts`, `computer-start.ts`, `computer.ts`; reasoning in
  [docs/agents/unattended-runs.md](../../../docs/agents/unattended-runs.md)): only the person's own sign-in makes, changes, switches on, re-keys or runs one (`requireMayUse`); switching off and deleting stay open. The body is one
  escaped JSON string apart from the person's words, and never in a title, a notice or a log line. A change that takes the trust from what came before (off or on, also by itself, new secret, other filters, another pair) calls
  `endUnsent`, which also changes the mark `computerFrom`: a delivery carries the one it was accepted under, and any path that queues one hands it on. No bot, workflow, check first, quiet mode, messenger or held run.
- A public route reads its body through `lib/read-body.ts#readBodyWithin` / `readTextWithin`, never `request.text()`,
  `.json()` or `.arrayBuffer()`: a chunked body names no length and would be buffered whole before any cap.
- **Zone**: a schedule's `timezone` is fixed, or the person's own with `timezoneMode: "follow"`; how it moves is in `tasks/AGENTS.md`.
- **A replay claim** goes back where a delivery ends before its admission, whatever its scheme; what the admission refuses gives back a permanent one alone. `admitRun` starts nothing without the claim. A timestamped one it asks for before it refuses anything, names the
  execution on it (it goes back for that execution alone from then on, `giveBackClaim`) and, once the run is charged, holds it for longer than a held run is kept. Never add a start that skips the admission, or a release that skips that.
- **Paused** (bot or everything): a webhook delivery is accepted as usual; `executeTrigger` keeps it in `heldTriggerRuns` (`held-runs.ts`: once per payload, 20 per routine, then one `filtered` row) and it runs once when the pause ends. Schedule slots are skipped.
  A suspended owner's slots are skipped too and their watchers not checked (`isAccountClosed`), but a webhook delivery or a queued run is refused at admission, not kept, also while paused (`holdTriggerRun` answers `suspended`; a directory's closure is still held by its pause).
- A held row stays small (payload cut to what a run frames, filters not re-run): read, delete and export them a few at a time, and drop them after 28 days. A `sensitive` or connector firing is never kept: its hold is let go.

## CHECK FIRST (SCHEDULED ROUTINES)

Reasoning for every rule below: [docs/agents/triggers-check-first.md](../../../docs/agents/triggers-check-first.md). Read it before changing `precheck.ts` or `lib/check-first.ts`, the part shared with recurring tasks.

- **What it is**: a scheduled routine (any, bot or not; never a webhook, event, manual "Run now" or task) looks at up to 3 pages or threads before its
  agent runs; a skip is `filtered` with its reason (no thread, notice or charge). Off by default. A page watched for changes is better an event trigger.
- **The cursor moves only when a run that was given the change completes** (`settlePrecheck`), never at check time. `executeTrigger` lets go of the
  hold in ONE `finally` (`settlePrecheckHold`): add no per-exit releases. A thread cursor never moves backward (`isBehind`).
- **The claim stops overlapping runs** (`claimPrecheck`: `inFlight` and `rev`). A claim that throws is retried once, then the slot is SKIPPED
  (`CLAIM_FAILED_REASON`), never run without it. It is idempotent per run: the hold with this run's own token (`triggers.precheckHolder`; the start time
  is for expiry only, two runs can share it) at its `rev` is its own, whatever its age (checked before the horizon), so a first try that committed and lost its answer is not "another run".
- **A settlement that throws is tried again** (`settleWithRetry`, short bounded waits, the wait injected in tests). A COMPLETED run that still cannot
  save leaves the hold as it is and writes `SETTLE_LOST_REASON` to `lastError` (`recordPrecheckSettleFailure`): a later slot may report the change twice.
- **An edit moves `rev`** (`invalidatedState`; a text, model, bot or check change) and drops every verdict, keeping `inFlight`; a run settles against the `rev` it claimed or only lets go
  (`settleSkip` answers `false` and the slot is SKIPPED, `EDITED_WHILE_CHECKING_REASON`: the run reads the routine it loaded at its start, which is the
  edited one). Clearing the check keeps and moves `rev`.
- **An unreadable source is never "nothing new"**: the routine runs with a note; its cursor stays. No cursor (or no page baseline) is a first look and runs.
- **Model gate**: one utility-model call, fail-open, capped daily, over the purpose the agent gets (bot's included), redacted. It judges only a page
  with a baseline, shown in full and not cut; a verdict is about content AND purpose.
- **A thread's text is read again at the point of use** (`reviewPrecheckInput`); lost access drops it and its cursor from the commit.
- **Never with the bot's computer or quiet mode** (`assertBotRoutineOptions`); a computer flag the bot cannot use is no conflict.
- **Cap**: counts with event triggers against `MAX_ACTIVE_EVENT_WATCHERS` by the `checksFirst` marker and index; `precheckColumns` writes it with `precheck`.
- **The save-time thread check only sees the grant** (a mutation cannot reach the sharer's shard): the scheduled scan is the authority, and
  `recordPrecheckReadability` is the backstop, for a thread and a page alike (3 unreadable slots in a row: `lastError` + ONE notice, count in `triggers.precheckUnreadable`; never
  pauses). A report carries when its slot looked (`at`); one at or before the source's latest look (`triggers.precheckSeen`) is ignored, so checks
  that overlap and report out of order cannot undo each other. `updateTriggerStats` keeps that reason; only it is cleared by a readable look or an edit.
- **What the agent is shown is cut (a page at 2,000 characters, a reply at 500) but its cursor covers all of it**, so the look says so in the run's input
  and the run log (`pageLengthNote`, `replyLengthNote`: "first N of M characters", and a selector narrows the check); the form says it too. Never read
  more than the fetch bounds, and never drop the note.
- A scheduled run's input is the template as it is now; a first look at a thread takes `settledBaseline`; a skip's `advance` rides with the verdict.
- Page reading and source normalisation are the event sources' own (`readPage`, `normalizePageTarget`, `normalizeThreadId`). What was seen reaches the
  run only as `<event-data>`.
