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

## CHECK FIRST (SCHEDULED ROUTINES)

- **Check first** (`triggers/precheck.ts`, `triggers.precheck` / `precheckState`) lets a scheduled routine (any, bot or not;
  never a webhook, event, manual "Run now" or a task) look at up to 3 pages or threads before its agent runs. Order in
  `executeTrigger`: this, then the quiet window, admission and the thread (never together with quiet mode: see below). A skip is `filtered` with its reason: no
  thread, no notification, no charge. Off by default. A page watched for changes is better an event trigger; the form says so.
- **The cursor moves only when a run that was given the change completes** (`settlePrecheck`, `commit`), never at check time; a
  failed or refused run commits nothing and reads the same window again. `executeTrigger` lets go of the hold in ONE `finally`
  (`settlePrecheckHold`) around everything after the claim: do not add per-exit releases. Cursors are keyed by source (`sourceKey`); a removed source's cursor is dropped at the next settle.
- **The claim, not the cursor, stops overlapping runs**: the cursor moves late, so `claimPrecheck` takes `inFlight` (and checks `rev`) in
  one mutation. A run that died is replaced after `PRECHECK_IN_FLIGHT_HORIZON_MS`. Do not rely on `reserveQuietWindow` here.
  A claim that throws is retried once; if it throws again the slot is SKIPPED (`CLAIM_FAILED_REASON`, recorded `filtered` in the run log), never run
  without the claim: two overlapping slots could then both run the agent on the same change. The cursors stay, so the next slot looks again.
- **An unreadable source is never "nothing new"**: the routine runs (fails open), told that one source could not be read, and that
  source's cursor stays. No cursor is a first look and runs. A selector that matches nothing is unreadable too.
- **Model gate** (`precheck.model`): one `getUtilityModel` call, no tools, no retry, a deadline, daily cap `triggers/precheck-model`
  (free to the person). Only a clean `work: false` skips; a cap, no allowed model, a throw or malformed output runs the agent. A skip
  stores the signature (`judged`) of the content AND of the purpose it was judged against (a hash of the instructions the agent gets, the bot's
  included), so neither the same content nor an edited bot is judged against a stale verdict. The purpose is judged in full or not at all: empty, or past
  `MAX_ROUTINE_CHARS`, the agent runs. `updateTrigger` also invalidates (`invalidatedState`) when the system prompt, input, model or
  check changes: it drops every `judged` and moves `rev`, but keeps `inFlight`, so the run underway still holds the change. That run settles
  against the `rev` it claimed (`settlePrecheck`'s `expectedRev`): on a mismatch it only lets go, writing no verdict and no commit, and `settleSkip` answers `false`: the slot then runs the agent
  (no claim to release) instead of being recorded as skipped. A routine not yet checked has no state, so the edit creates one at `rev` 1,
  and `claimPrecheck` refuses a routine whose check was removed. A verdict that cannot be recorded at all (the settle throws) runs the agent holding its claim. It judges only what it is given IN FULL: a
  page whose escaped text fits the excerpt (a `Look` with a `signature`). Never a thread (only the newest reply is shown), a cut page or a run with
  an unreadable source: a "nothing to do" about part of a change would bury the rest. Everything sent to it (instructions, page addresses, page text) and its reason pass `redactSecrets`; the agent's input and the sources' keys do not.
- A model skip settles the page verdict AND the advances of threads that held only non-reply rows in one write (`settleSkip`'s `advance`,
  merged with no revision move): the page change is not delivered, but a scan must not restart at the old cursor every slot. The gate is told it
  judges the page's CURRENT content, which changed since the last look, never what kind of change happened: the cursor keeps only a hash.
- A first look at a thread takes `settledBaseline` (before a reply still being written), not `baseline`, so that reply is reported once it
  settles; replies that were already settled behind it may then be shown with it. A thread scan reads the oldest 60 rows past its cursor, so a skip moves the cursor past rows that held no reply (`advancePrecheck`,
  refused while a run holds the cursors); a skipped page needs no move.
- **Never with the bot's computer**: a run that has shell and file tools has no one to approve them, and page text or another person's
  thread reply must not reach it (a webhook payload never drives a shell either). `assertBotRoutineOptions` refuses both together on
  create and update, in either order; `executeTrigger` also never gives a checked routine the computer.
- **Never with quiet mode**: a quiet routine skips a slot when the workspace was quiet whatever its sources did, so a change would wait for a
  busy day. `assertBotRoutineOptions` refuses both together, in either order.
- **Cap**: a routine that checks first is a fetch every slot, so it counts with event triggers against `MAX_ACTIVE_EVENT_WATCHERS`
  (`assertWatcherCapacity`; checked when switching on, and when adding the check to a switched-on routine). `triggers.checksFirst` is the
  marker the count reads by index (`by_userId_checksFirst_enabled`); `precheckColumns` writes it with `precheck`, always together.
- `updateTrigger` asks `assertThreadWatchable` only for thread sources the routine did not already check: the form sends the stored option
  back with every save, and a deleted or unshared thread must not fail an unrelated edit.
- **The save-time thread check can only see the grant.** A mutation cannot reach the sharer's shard (`callOnShard` is for actions), so it cannot
  see that a shared thread was locked, deleted or unshared since; the scheduled scan (`latestThreadReply`, on the owner's shard) is the authority.
  The backstop is `recordPrecheckReadability`: a thread source unreadable for a reason the owner can fix (`isOwnerFixableCheckFailure`; an outage
  neither counts nor clears) for `PRECHECK_UNREADABLE_SLOTS` slots in a row sets the trigger's `lastError` to a plain reason and sends ONE
  notice per episode (routine name only, never thread text; dedupe on the episode's start). The count lives per source in
  `triggers.precheckUnreadable` (`key`, `since`, `slots`), next to the cursors rather than in them. A readable look clears it, and `updateTrigger`
  drops it with the source or the check (`prunedUnreadable`, or cleared when the check is removed).
  It never pauses the routine, and the routine still runs with the note. `updateTriggerStats` keeps the reason on a completed run
  (`standingPrecheckReason`); the recording mutation and an edit clear it, and only when it is this reason.
- Page reading and source normalisation are the event sources' own (`readPage`, `normalizePageTarget`, `normalizeThreadId`).
- What was seen reaches the run only as `<event-data>` (`buildEventPayload`); the model's reason goes into the run log only.
