# SUB AGENTS — AGENT NOTES — REFERENCE

The rules are summarized in `backend/lunora/sub-agents/AGENTS.md`, which agents load automatically; this file holds the
detail. Paths are relative to `backend/lunora/`.

## WHO A CHILD WAITS FOR

- **A supervised chat supervises what it starts.** A child used to take only its bot's mode, so in a supervised chat one approved delegation let
  its automatic tools (search, shell, code) run unasked. The mode is read from the chain each time tools are built, not stamped at the start: a
  lead switched to supervised holds its running children at their next resume, and one switched back releases them. A failed read is
  supervised. A lead in the trash still counts. A copy the owner makes of a held child (a branch, a side chat) starts supervised, since a copy has no lead to read.
- **A one-shot child pauses for approval** when the owner's chat or a task started its chain (`sub-agents/execute.ts`,
  `pauseForApproval` for every non-worker run outside an eval's chain). The task round itself still drops its own `ask`
  tools: only the child it delegated to can wait, because the parent's delegate call returned at admission. A task round
  has `delegateToSubAgent` only when its owner set the tool to `auto` (a headless run drops `ask`).
  - **Who cannot start a chain**: a trigger run gets no tools, or only the bot's shell and file tools
    (`triggers/execute.ts`); a messenger reply's tool groups never include sub-agents (`messenger/lib/reply-tools.ts`);
    an outside agent's run turns the sub-agent tools off (`chat/lib/tool-permissions.ts`). A trigger still names itself
    on the chain, so the rule below holds if its tools ever widen.
  - **An eval's chain never waits** (`chainSource` `eval:<resultId>`, `chainPausesForApproval`): an eval measures one
    headless answer, so its child refuses an `ask` tool as any headless run does.
  - **One waiting child per source.** Each task or trigger run starts a fresh thread, so the per-thread cap of 3 never
    fills across runs. The run names its source (`runHeadlessAgent({ chainSource })` → `ToolCtx.chainSource` →
    `subAgentRuns.chainSource`, `task:<taskId>` / `trigger:<triggerId>`), a nested child inherits it, and while a run of
    that source is `awaiting` (`by_chainSource_and_status`) its next delegation is refused with `chainWaitProblem`, which
    the delegating run reads as the tool's error. Admission alone misses children that were all running when admitted (a
    round's three, or round 1's child still running when round 2 delegates), so the pause checks again: `markRunAwaiting`
    reads the same index in the transaction that writes `awaiting`, so two children of one source reaching `ask` at once
    serialize. The first waits; the later one does not: its run ends `failed` with `chainPauseProblem` as its result
    ("another sub-agent this task started is already waiting for the owner"), and that end denies its request, so the
    tool is refused, as in an eval's chain. The check runs on a run's first pause only (never resumed, no `resumedBy`):
    a child the owner already answered keeps its right to wait, so its next `ask` waits even when a newer sibling of the
    same source waits meanwhile. So a source has at most one child waiting on its first request, plus any it already
    answered that paused again; the owner never gets a second unanswered first request from one source.
  - **The wait comes before the notification.** `recordPendingToolApprovals` moves a sub-agent's run to `awaiting`
    (`markRunAwaiting`, bound to the resume it runs under: `subAgentResumedWith`, 0 for a first pause) in the mutation
    that records the rows, before the thread's `awaitingInput`, the reminder and the notification. A refused pause (the
    rule above, a run that ended or was resumed again meanwhile, a worker's or a missing run) leaves the requests it
    recorded denied and sends nothing; a notified request finds its run waiting, so an immediate answer is never refused
    as still working. The mutation returns whether the pause stands (`subAgentWaits` on a continuation, which then settles
    nothing itself: `settleSubAgentRun` writes only its end). A continuation whose
    pause again is refused ends its run inside its own stream, before that stream's final chunk, so that end does not stop
    the stream (`finishRun`'s `fromOwnContinuation`): it closes quietly instead of reading "stopped". The pause's snapshot keeps the source (`ToolRunConfig.chainSource`) and the continuation puts
    it back on its tool context, so a resumed child's own sub-agents still count; an older snapshot without it falls back
    to the per-thread cap. A worker never waits, but its runs carry the source too (`createRun` and `messageWorker` store
    it, `claimRun` hands it to the run), so a one-shot child a worker delegates counts toward the limit, and in an eval's
    chain it never pauses. A chat-started chain has only the per-thread cap.
  - **The owner is told** by the pause itself: `recordPendingToolApprovals` writes a `tool_approval` (or `ask_user`,
    `secret_request`) notification to the child thread's owner, linking to the child's thread, plus the phone push and the
    four-hour reminder; the dedupe key is the approval id. A sub-agent's pause names who started its chain in the body
    (`chainStarterLabel`: "a task", "a trigger", else the dispatch source); the owner's own chat adds none.
  - **A question** is the same pause, for a child of a chain the owner's own chat turn started only (no task, trigger or eval
    `chainSource`, origin `lead`, at any depth, and again from the snapshot at a resume: `chainMayAskQuestions`). Such a child
    keeps `askUser` (alone among the person-only tools; `ask`, never `auto`; the prompt says it may ask only then), stops on it,
    the thread and notification say "question", and the owner answers or dismisses on the child's thread or from the parent's
    card (`answerAskUser`, no files from the parent). An answer ends the child's own wait on the thread; a dismissal carries the
    run on without one; a Stop, the reaper or an expired request clear it. When a pause holds a question beside another request,
    the first answer resumes the run, so the other can no longer be answered (`SUB_AGENT_STILL_WORKING`) and closes when the run
    ends; the list says so (`othersOpen`) and each card shows a note. The answered question's tool delivers that one answer: the
    continuation offers `askUser` again only if the rebuilt tool set did (`withoutToolOffered`).
    While a pause of the owner's bot (its sub-agents' chats included) or of everything of theirs stands, an answer or a dismissal
    is refused whole (`resumeClaimedRun`, code `PAUSED`): the question stays open and the run keeps waiting, and the card shows
    the pause's message; after the resume the same answer goes through. A child of a task, trigger, eval, messenger reply or
    outside agent never gets the tool: a question nobody reads would wait up to a week and hold its task's later rounds.
  - **Where it shows**: the child's thread (answer there), the parent conversation's `listSubAgentApprovals` card (the task
    run's thread), and the bell. The snapshot keeps `dispatchOrigin`, so an answered child still dispatches as the task's
    unattended origin, not as the lead.
  - **Tasks are not held.** The round ends on its own answer (`completeRound`), the recurrence sweep reads only the task's
    own status, so the next slot runs as usual; the child's result posts back to the round's thread when it ends
    (`postRunResult`).
  - **Timeout**: the request's own expiry (`PENDING_APPROVAL_TTL_MS`, 7 days) reaps the run with
    `SUB_AGENT_APPROVAL_EXPIRED_MESSAGE`, posted back to the parent.

## LIFECYCLE

- **A new message in a child ends its wait.** The send (`chat/http.ts`, `afterSave`) calls `afterOwnerMessage` after the
  save and its claim, for every content type and for a resend. A send that starts a new thread skips it.
  - The call runs in its own transaction, once per send, also when the stream or run fails after the save. A failed
    call is retried once (`AFTER_SAVE_RETRY_MS`), so it never fails the send.
  - `endApprovalWaits` reads the child's waiting runs and the latest turn's open requests, with no pending-row
    history. A run ends only when none of its requests is still open on that turn, so a wait its continuation started
    again stays.
  - The same call releases the results held for the thread (`releaseHeldResults`). It isn't gated on a pending request,
    because the send itself may have just closed one (`discardPausedThreadSecrets`).
- **A hard delete ends the thread's runs** (`endSubAgentRunsOfDeletedThread`, on `agent/threads.ts`'s first page):
  - It sets the thread's `deletingAt` first. From then on a going thread takes no post (`isGoneParent`), admits no new
    run (`admitCommon`, "This chat is being deleted."), and its worker queue starts nothing (`startNextWorkerRun`, with
    `claimQueuedRun` as a backstop; a worker whose row is already gone starts nothing either).
  - The mark holds for an hour (`isGoingThread`, `DELETING_HOLDS_MS`). A chain that fails or is abandoned has no hook to
    clear it, so past that the thread is live again.
  - It marks every unposted result bound for the thread `postFailed`, and cancels its worker queue newest first. Both
    are paged, with a continuation past a per-call bound (`markDeletedThreadResults`, `cancelDeletedThreadQueue`).
  - It ends the runs the thread is the child of first, so the Stop path then reaches what that child delegated. Then it
    ends what the thread delegated, including worker messages the user typed, which a Stop leaves alone
    (`delegatedTree`'s `withTyped`).
  - The tree reads one page per status, so the rest of what the thread delegated ends in batches of 100 with a
    continuation (`cancelDeletedThreadDelegated`), scheduled only after a pass that ended something. Before then, a
    queued run of a going or missing lead is refused at claim (`claimQueuedRun`, `isLeadGoing`). A worker's line stops
    at such a run (`startNextWorkerRun`), so the refusal doesn't walk the line.
- **A result waits while its parent has a request its owner can still answer** (pending, unexpired, and open on the
  parent's latest turn; `waitsOnOpenRequest`), as well as while the parent's one-shot run goes.
  - An answer (`resumeClaimedRun`) or a send releases it.
  - The run records the token and due time of its current post check (`postCheckId`, `postCheckAt`), and a check acts
    only while its token is current. A release supersedes the pending check only if it moves the time forward, or if
    the check is more than a minute overdue (it may have been deferred or dead-lettered); otherwise it schedules nothing. Nothing is cancelled, so a rolled-back release leaves the old check in place. The
    backed-off recheck covers an expiry.
- Every end goes through `finishRun`, so a resumed run's live continuation stops too (`liveContinuationOf`).

## THE LEAD WAITING

- **Why a tool in the run, not a pause.** `waitForSubAgents` polls (`readWaitedRuns`, every 2 s) inside the lead's own
  queue invocation. A longer wait would need the run to stop and resume like an approval; past the bound the result is
  simply posted, as without a wait.
- **Bounds.** A job gets 14 minutes and `jobs` runs 20 at once for every reply, task round and approval. One call waits
  3 minutes at most, all calls of a run end 4 minutes after its tools were built, one reply per user waits and 5 overall.
  The places are claims on `__root__` (one transaction decides for everyone) and lapse 30 s after the wait's end, so a
  dead worker frees its place. With no place or no time left the call answers at once (`busy`, `no_time_left`).
- **Its own queue.** A queue scales its consumers only after a batch finishes, so a child enqueued on `jobs` could sit
  behind the lead that waits for it. `subAgents` carries the child runs; nothing on it waits for another job, because a
  headless run never gets the wait tool. A child's approval continuation still runs on `jobs`: a later wait for such a
  resumed child can run into its timeout when `jobs` is saturated.
- **Exactly once.** The saved wait answer only records `resultTakenBy` (the reply's `replyKey`). The run's pending post
  check decides (`takingReplyOutcome`): while the reply's newest stream is live it looks again; ended well, it sets
  `resultTakenAt` and posts nothing; stopped, failed, timed out or gone, it posts. A step that was never saved records
  nothing, so the result is posted as usual. A regenerate after a reply ended well leaves the result on the old branch,
  as it would a posted message.
- **Waiting on a person** (an approval, a question, a computer's prompt, or a worker's message queued behind any of them)
  ends the wait at once: `needs_answer` when every waiting child asks a QUESTION (`readWaitedRuns` reads `needs` from the
  child's open requests, `sub-agents/pending-question.ts`), `needs_approval` otherwise, so the lead never calls a question an
  approval and is told not to answer or guess it. The reply finishes and tells the owner; the parent's card still lists and
  answers the question while that reply is live. The child is not handed over (it has not ended), so its result is posted
  once when it does, after the reply, as without a wait.
