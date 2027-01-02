# TASKS — AGENT NOTES

The rules for working in `backend/lunora/tasks/`. State machine and idempotency are explained at the top of `internal.ts`. The daily
schedule ideas job (`schedule-ideas*.ts`): read `docs/agents/tasks-schedule-ideas.md` before touching it.

## RUNNING A ROUND

- Every hand-off is a mutation: `claimRound` inserts the `taskRuns` row and charges the daily limits in one
  transaction; `completeRound` finishes only a run still `running` whose cycle is still the task's. A late or
  redelivered result is a no-op (`cancelled`), never a second run. Rounds go on the jobs queue (`enqueueJob`), not the scheduler.
- **A round on the person's own computer** (`tasks.computerAgent`; `computer*.ts`; read "The tasks that start one" in `docs/agents/unattended-runs.md` first): set up, changed and started from the person's own sign-in alone (`worker.ts#requireMayStart`; a new way to start a task asks it too, and says who began the cycle: `CycleCause`; one that waited goes through `releaseTask`). `startComputerRound` judges, charges and sends it in ONE transaction, so `claimRound` only names it. It is a new chat in a worktree there, with one attempt, and ends as its turn does (`computer.ts#roundOwner`): status `finished`, which nothing checked, or `cancelled` with the task `todo` when nobody answered. `tasks.lastEnd` says how the last run ended and WHO worked it: never judge a result by who has the task now. A slot the computer cannot use goes through `skipComputerRound` (one row and one notice for all in a row with one reason, never made up for), never through `refuseRound`. A reader of run statuses knows `finished` and `skipped`. An absent `computerAgent` in an edit KEEPS it.

## RECURRING TASKS: MISSED AND OVERLAPPING SLOTS

- The sweep is `checkDueTasks`, on the shard's minute tick and on housekeeping.
- **One look per slot.** The sweep advances `nextRunAt` before deciding, so a task that cannot start is not re-examined every minute.
- **Next slot from `now`, never from the slot being served** (`nextRecurrenceAt(cron, now)`). After an outage of several slots, the first sweep starts ONE catch-up run and moves on to the next future slot: no burst, no "missed N slots" queue.
- **Stale rounds are failed BEFORE the due scan.** A round that went silent during an outage is failed first, so its slot starts the catch-up instead of being skipped as "still running".
- **A slot a task cannot run now is recorded, not dropped.** `lastSkippedAt` and `lastSkipReason` on the task: `still_running` (queued or running), `awaiting_review` (needs review), `blocked` (already blocked, or found blocked by `startTask` at this slot; it runs once its dependencies finish), and what a check adds (below). The task view shows it while the task repeats (`task-skipped-slot.tsx`). A skipped slot is NOT run later; `updateTask` clears it with the schedule.
- **Only real slots are recorded** (`latestSlotAtOrBefore`): the latest slot at or before the sweep on the scheduler's own 15-minute grid, never before `createdAt`, at most a week back. A schedule that matches no date records no skip, and costs one cron search, so a skipped task never holds up the rest of the batch.
- **A schedule whose runs cannot start, or fail for a reason only the owner can cure, pauses** (`schedule-pause.ts`, pure; by the triggers' rule and sets, `triggers/failure-streak.ts`): the third in a row pauses, a daily limit or a passing failure never counts, a left organization pauses at once. A refusal at the claim leaves ONE `error` run row per cause until a round starts (`runStreak.logged`), and tells the owner once if they did not start the run themselves (`told`); the count goes on until a run succeeds. `cycleOrigin` says who asked, also for a round that waited out a pause. `schedulePaused` holds the reason until `resumeTaskSchedule` or an edit, and the stuck sweep leaves such a task alone. The form sends the `revision` it read, and `updateTask` refuses it (`data.code: TASK_CHANGED`) once the definition or the pause is another (`revision.ts`: a new form field goes in, what a run writes stays out). Goals work the same (`updateGoal`, `GOAL_CHANGED`); on the web both forms use `use-newer-version.ts`. A new refusal gets a cause and an outcome there. A suspended account is no failure: its slots are skipped (`account_closed`), and a task that does not repeat leaves a notice for the owner's return.
- **A stopped schedule has no `nextRunAt`** and sorts first in `by_recurring_and_nextRunAt`: every read of it takes `gt("nextRunAt", 0)`, or two stopped tasks use up their owner's share and one hides the shard's next wake-up. A person stops one with `pauseTaskSchedule`: `schedulePaused` again, told apart by its reason, so `resumeTaskSchedule` and an edit end it the same way. A `blocked` one goes back to `todo`, or its dependencies would still start it.
- **`waitAfterRunMinutes` repeats without a clock** (never beside a cron). **Every write that ends a run spreads `nextWait`**, which counts the wait from that moment: `completeRound`, `refuseRound`, `failStaleTask`, `cancelTask`, and `reviewTask`'s approve and reject. A run under way is not a skipped slot: the sweep only moves `nextRunAt` on, so the row always has a time to come back to and a missed end cannot stop the task. `getTaskBoard` shows no next run until the wait began (`isWaitNotStarted`). A wait that ends in a pause starts with the pause's end (`releaseHeldTasks`). In `updateTask` an absent field KEEPS the wait (`null` removes it).
- **A cron is read in `timezone`, UTC when none.** `timezoneMode: "follow"` stores the zone in force too; every writer of `userSettings.timezone` moves those rows in its save (`applyPersonTimeZone`, triggers too).
- **A moved schedule keeps its pending wall-clock slot** (`movePendingSlot`), not "the next match after now", which repeats or loses a slot. One already due keeps its old zone until it is served (`zoneAfterSlot`).
- **A skip never touches `updatedAt`.** The stale-round check reads it as the run's last sign of life; bumping it would keep a dead run alive.
- Fairness: at most `MAX_RECURRENCES_PER_USER_PER_SWEEP` per user and `SWEEP_BATCH` per sweep; the rest are the oldest-due next minute.

## CHECK FIRST (`precheck`)

Read [docs/agents/tasks-check-first.md](../../../docs/agents/tasks-check-first.md) before changing `precheck.ts` or `check-state.ts`; the looks are shared with routines (`lib/check-first.ts`).

- **Only a slot looks**, in an action the sweep queues (`queueTaskLook`). The task stays at rest: no charge, run row, notice or `updatedAt` for a skip. `finishTaskLook` takes the look's token once and judges the task again before it queues the cycle.
- **The cursor commits in the write that marks the task done** (`committedCheck`); every other end spreads `RELEASED_CHECK`. A new writer of `done`, or of an end, spreads one of them. `needs_review` keeps the change.
- **What was seen is `precheckGiven`**, told to every round as data ahead of the prompt. A chat's access is read again before each round. It never goes to a client, an export, or a chat others can open.
- **No run of such a task gets a tool that runs commands** (`WITHHELD_WHEN_CHECKING`, by `getTaskRunLimits`), and a coding agent is refused with it. A new such tool joins the list.

## A FAILED RUN IS NEVER RECORDED AS SUCCEEDED

- Three writers fail a run, and each writes `failedTaskPatch` (`status: "failed"`, `lastError`, no
  `resultSummary`): `refuseRound` (the claim refused the round), `completeRound` on an `error` outcome, and the
  stale sweep (`failStaleTask` in `checkDueTasks`). An earlier run's result would otherwise read as the outcome of
  the run that failed; that answer stays on its own `taskRuns` row. Every worker's round ends through `failTask` (its `leaves` says whether the task failed or is free again) and `finishTask` (`round-end.ts`), which count toward the pause; what differs between workers is in `WORKERS` (`worker.ts`).
- `reviewTask` rejecting a result is the one other writer of `failed`: `lastError: "Rejected in review"`, and `resultSummary` stays, as what the person rejected.
- The stale sweep also sends an inbox failure: a catch-up in the same sweep clears `lastError`, and a round that never started has no run row.
- A run is `passed` only on a verifier pass. An unchecked answer is an `error` run and a `needs_review` task; an empty one is an error.
- Only `completeRound` reaching `done` sends a success notification (`notifyTaskRound`); an error, a
  `needs_review` result and the stale sweep send a failure, and a decision in `reviewTask` sends none.

## STUCK TASKS: 2 AND 7 DAYS

- A `blocked`, `failed` or stopped task (`isStopped`: `todo` with `lastEnd.how: "stopped"`) with no progress gets the owner's notice at 2 and 7 idle days, once per level and episode (`escalateStuckTasks`).
- Only tasks whose `stuckCheckAt` is due are read (index `by_status_and_stuckCheckAt`, `gt(0)`). **A write that moves a task into or keeps it in `blocked`/`failed`, or stops it, and sets `updatedAt` also sets `stuckCheckAt` (`firstStuckCheckAt`) and calls `noteShardDue`**, or the task is never looked at, or waits for housekeeping.
- A blocked task waiting, through its dependencies, on a `needs_review`, failed or stopped (`lastEnd`) task is re-checked daily, not notified (`waitOf`); rejecting or retrying that review restarts its clock. A failed or stopped recurring task is re-checked after its next slot.
- One the person stopped themselves (no `lastError`) is asked about only while something waits behind it (`isHalted`); once it is no longer watched, what comes to wait for it later is told of itself (`isWatched`).
- A notice is written before its level is recorded; a failed write is retried in an hour. The notice carries the title only (`task_stuck`).

## WHAT A RUN MAY USE

- `tasks.scope` (`scope.ts`) limits tools, files and skills. A list only narrows; absent it limits nothing, empty (or all gone) it leaves nothing. `updateTask` without `scope` KEEPS it (`null` removes it).
- Runs read it from the task row by `chainSource` (`task:<id>`), never from an argument, so repairs, sub-agents and resumed children are held to it: tools in `buildAgentTools`, knowledge in `searchKnowledgeBase`, rule files in `runProjectFor` (which also drops the project's team notes under a file limit), a sub-agent's skill in `sub-agents/execute.ts`. A read that fails gives nothing. A new way to read a person's files in a headless run must ask it too.
- A coding-agent task takes none: its sandbox has its own tools. `chainTaskRunId` carries the round to the tools and, as ids only, to MCP servers (`mcp-task-meta.ts`). `tasks.byKey` says who made a task: a run's saved prompt is the person's only with nothing of others in it (`execute.ts`), and a new text a prompt takes in joins that test.

## WHERE A RUN GOES, AND ITS EFFORT

- `tasks.runDestination` (recurring tasks only; unset = `new_thread`): `new_thread` each run, `continue_thread`
  (append to `lastRunThreadId`), or `fresh_context` (same thread, a divider, no earlier turns sent).
- `claimRound` decides with `pickRunThread`: it continues `lastRunThreadId` only while that thread is the owner's,
  not deleted, temporary, locked or host-run, not busy with a reply, and in the task's `projectId`. Anything else starts a new thread, so
  moving the task to another project (or the thread out of it) starts a new thread. Never clear
  `lastRunThreadId` to force this; the run history links to it.
- `fresh_context` sends no earlier turns on every round of the cycle, and only round 0 writes the divider. The claim
  carries the attempt being repaired (`repair.previousAnswer`); the runner drops it from the prompt only when the round
  really continues a thread with its history (`repairFor`), after its last re-check. A goal's later rounds inside one run read that run's own turns.
- The project takes WRITE access (`writableProject`: the owner's own, or an organization project nobody owns;
  the rule of moving a thread into a project), checked when the task is saved and again by `resolveRunPlace` at
  every claim. Saving a project without it is refused; the task's own project that lost it is dropped on edit.
  At a run, it files nowhere and records `lastRunNotice: project_unwritable`.
- A locked chat is never written by a run (no unlock proof): choosing to keep a thread whose chat is locked is
  refused at save; at a run `pickRunThread` starts a new thread (`thread_locked`).
- A live chat reply (a `pending`/`streaming` stream: the thread's run lock) or a chat waiting on its owner
  (`awaitingInput`: a newer turn would make the pending answer stale) means a new thread (`thread_busy`).
- A chat shared by public link is never continued (the link shows the live path): `thread_shared`, hand over.
  The runner re-checks with `runThreadProblem` right before its first write and records the precise reason; a
  deleted kept thread is `thread_unavailable`. A chat send DURING a task run is not held back: that needs the run
  to own a stream (#565).
- `lastRunNotice` is cleared by the next run that went where the task says; the task view shows it. Only round 0
  writes it, and a late action writes it only for the current cycle (`recordRunNotice`).
- A passing fallback (`thread_locked`, `thread_busy`: `isPassingFallback`) keeps `lastRunThreadId` on the old
  thread (`completeRound`'s `keepLastThread`); a moved or deleted thread hands over to the new one.
- Filing stays best-effort (`.catch` + log): a project deleted mid-run must not fail a paid run.
- The run gets the project's `always` rule files as `PROJECT CONTEXT:` in `system` and its `auto` ones as
  `projectInstructions`, from `projectRunContext` (the chat runs' helper, same cap), re-read with `runProjectFor` right before the run uses them (access can go in between).
- A repair round continues the thread its cycle's previous round ran in (`resolveRunPlace`), after a passing fallback not `lastRunThreadId`.
- `continue_thread`: after the verdict the thread may be compacted from the provider's still warm cache (`warm-compaction*.ts`). Its call is the run's last request plus one message: change nothing else in it, or it pays full price. Detail: `docs/agents/backend-chat.md`. A round records its chat as soon as it has one (`recordRunThread`): the chat names its task from the run rows (`getThreadTasks`, `taskRuns.by_user_and_thread`). A new kind of run that writes into a chat sets `taskRuns.threadId` too.
- The divider is `agent/context-reset.ts` (`appendContextReset`): an empty `system` row models never see, written before the run, which passes
  `contextOptions: { recentMessages: 0 }` (`freshContext`; no thread summary either). Not `statelessMode`: it skips the order bookkeeping.
- A new run thread is filed in `tasks.projectId` from `onThread` (so a failed run is filed too); a deleted project leaves it unfiled.
- `tasks.reasoningEffort` is on the chat's 0-100 scale (the effort slider) and wins over the skill's; a coding-agent task takes none.
- A tool that sends or pays is left out of a task run (nobody can approve it) and named on that round's `taskRuns.unavailableTools`, written before generation so a failed run has it too. Triggers build no server tools.
