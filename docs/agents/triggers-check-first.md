# Check first (scheduled routines)

The reasoning behind the rules in `backend/lunora/triggers/AGENTS.md`. Code: `backend/lunora/triggers/precheck.ts`, the run in
`execute.ts`, the option's writers in `functions.ts`.

The looks, the model gate, the re-read of a chat and the pure state rules live in `backend/lunora/lib/check-first.ts`, shared with recurring
tasks, which have their own flow: [tasks-check-first.md](tasks-check-first.md). A change there changes both.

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
  against the `rev` it claimed (`settlePrecheck`'s `expectedRev`): on a mismatch it only lets go, writing no verdict and no commit, and `settleSkip` answers `false`: the slot is then SKIPPED
  (`EDITED_WHILE_CHECKING_REASON`, recorded `filtered`), not run: the run would use the routine it loaded at its start (the edited one), and with no claim nothing would
  be committed, so the next slot would deliver the same change again. The next slot looks under the edited routine. A routine not yet checked has no state, so the edit creates one at `rev` 1,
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
  The backstop is `recordPrecheckReadability`, for a thread and for a page alike (a page can go away or stop matching its selector; a thread's access is the one the save cannot see): a source unreadable for a reason the owner can fix (`isOwnerFixableCheckFailure`; an outage
  neither counts nor clears) for `PRECHECK_UNREADABLE_SLOTS` slots in a row sets the trigger's `lastError` to a plain reason and sends ONE
  notice per episode (routine name only, never thread or page text; dedupe on the episode's start). The count lives per source in
  `triggers.precheckUnreadable` (`key`, `since`, `slots`), next to the cursors rather than in them. A readable look clears it, and `updateTrigger`
  drops it with the source or the check (`prunedUnreadable`, or cleared when the check is removed).
  It never pauses the routine, and the routine still runs with the note. `updateTriggerStats` keeps the reason on a completed run
  (`standingPrecheckReason`); the recording mutation and an edit clear it, and only when it is this reason.
- Page reading and source normalisation are the event sources' own (`readPage`, `normalizePageTarget`, `normalizeThreadId`).
- What was seen reaches the run only as `<event-data>` (`buildEventPayload`); the model's reason goes into the run log only.

## Added with the second review rounds

- **A scheduled run's input is the template as it is NOW** (`executeTrigger`), not the payload queued with it: the check judges the current
  template, and the cursor commits for what the agent processed. A manual "Run now" keeps the payload it was given. Only `schedule.ts` queues a
  non-manual scheduled payload, and it is the template.
- **A thread's text is read again at the point of use** (`reviewPrecheckInput`, called after admission, before the prompt is built): the run waited for
  admission and made its thread after the check read the thread, and a thread locked, deleted or unshared since must not reach a new destination.
  Text that can no longer be read (any error counts) is left out, the run is told a source could not be read, and the cursor of that source is
  dropped from the commit so the reply is reported again.
- **A thread cursor never moves backward** (`isBehind`): the commit, a skip's advance (`settleSkip`) and a late `advancePrecheck` all keep the stored
  position when theirs is behind. Page cursors have no position and are replaced.
- **A source key is unambiguous** (`sourceKey` encodes the address and the selector). A cursor under an earlier key matches nothing and is dropped at
  the next settle: the page is looked at afresh, which runs the agent once. Safe, and no data is at rest for this unreleased feature.
- **The model gate never judges a first look, a cut page or a page with no baseline** (a `signature` needs a cursor `hash`, no truncation and a page
  that fits the excerpt): a "nothing to do" there would hide content nobody delivered.
- **Clearing the check keeps and moves the revision** (`invalidatedState(state, [])`): a re-add starts past every claim taken before the clear.
- The unreadable reason is written to `lastError` only when no other error is shown; the notice is sent either way.
- **A stale computer flag is no conflict**: `assertBotRoutineOptions`' `botComputerUsable` counts the flag only while the bot has its computer on;
  saving a check-first routine drops a flag the bot cannot use, so turning the computer on later gives the routine none. The form agrees.
- The run export blanks a run's prompt and payload by what THAT run read: `triggerExecutions.quotesThread`, recorded with the prompt (`updateExecution`), is
  true when the prompt kept a thread's text after the point-of-use read. A source removed later brings nothing back. A run recorded before it said (and an
  event watcher's run) falls back to what the routine watches now (`collectTriggerRunsForExport`). The in-app run list hides a prompt by its own rule
  (the run's thread is locked), not by this.
- **Reports of readability are ordered by when the slot looked** (`at`; `triggers.precheckSeen` holds each source's latest look). Checks can overlap and
  reach `recordPrecheckReadability` out of order: a report at or before the latest look is ignored (so a retry counts once), an older failure cannot
  recreate a streak a newer success ended, and an older success cannot erase a newer failure. A readable look is reported on every slot, with a streak or
  without, so a late failure has something to be older than. A column of its own, beside the counts: a field added inside their objects would be a changed shape.
- **The excerpt is smaller than what the cursor covers, so the run is told.** A page is shown to the agent as its first 2,000 characters (`buildEventPayload`)
  and a thread's reply as its first 500, while a completed run commits a cursor for the whole page or reply: a change beyond the excerpt would be seen at no
  later look. Raising the excerpt only moves the line (the run's input is bounded, and so is the model gate's), so the look says plainly "first N of M
  characters" (`pageLengthNote`, `replyLengthNote`, the page's `at least` when the fetch cut it too) as part of the summary, outside the data. It is in the
  run's prompt, so it is also in the run log, and the form's selector hint says the same: a selector narrows the check to the part that matters. `N` counts
  what is shown, not what escaping made of it (`eventExcerptCut`). A page that is cut is still never judged by the model gate.
- **A settlement is tried again, and a lost one is visible.** `settlePrecheck` is idempotent (a try after one that committed changes nothing), so
  `settleWithRetry` tries it three times with short waits. A completed run that still cannot save leaves the hold as it is (it lapses by itself) and writes
  `SETTLE_LOST_REASON` to `lastError`: the cursor is behind, and a later slot may report the same change again, which the owner is told rather than shown a
  clean run. A run that did not complete has nothing to commit, so a hold it cannot let go of only delays the next slot and is logged.
- **A claim is idempotent per run, and a run is a token, not a start time.** `precheckRun` makes one random token per execution, used by every try of its
  claim and by its settlement. A first `claimPrecheck` that committed but lost its answer is retried with the same token, `startedAt` and `rev`, and
  `claimedState` gives the state back as it is, before the horizon check, so the run goes ahead instead of being skipped as "another run" behind its own hold.
  Two executions can start in the same millisecond, so the start alone would let the second take (or settle) the first's hold: it stays for expiry
  only. The holder lives in its own column (`triggers.precheckHolder`), written with the claim and cleared with the settle: a field added inside
  `precheckState.inFlight` is a changed shape, which the schema gate refuses.
- **An edit that changes the bot is a changed routine** (`updateTrigger`: a different or cleared bot moves `rev` like a change of text or model), because the
  bot's instructions are part of what the gate judges against; a settlement claimed before it is refused.
- **The export blanks by what the run said, and only an event watcher's run falls back.** A check-first run records `quotesThread`; one that did not (an event
  watcher's) is blanked when the trigger watches a thread. A thread added to a routine later changes nothing about runs already made.
