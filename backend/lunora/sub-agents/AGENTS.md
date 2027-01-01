# SUB AGENTS — AGENT NOTES

## INVARIANTS

- **Sub-agents** (`sub-agents/`) — `delegateToSubAgent` admits a
  `subAgentRuns` row (owner of the parent thread only; depth ≤ 2 counted via
  `by_childThreadId`; ≤ 3 queued/running/awaiting per PARENT THREAD — the tool cannot
  see its run; `subAgents/run` rate limit; one `chargeRound`), then the `subAgents`
  queue runs `runHeadlessAgent` in a child thread linked by a
  `threadRelationships` row with `branchType: "subagent"`. `finishRun` is the
  only end of a run (frees the fan-out slot, notifies); a reaper fails a
  silent run. A cloud run's loop beats once a minute (`beatRun` → `beatAt`) and
  `watchRunBeat`, scheduled at `claimRun`, fails a run silent for 3 min with
  `INTERRUPTED_RUN_MESSAGE`: a dead worker's redelivery is refused by the claim,
  so nothing else ends it before the reaper. An interrupted run is not resumed (no
  tool marks yet). The delegate call returns at admission; a lead waits only through
  `waitForSubAgents` (next bullet). The post-back is `postRunResult`, once per `resultPostedAt`, and
  WAITS while the parent thread has a pending/streaming `persistentStreams`
  row (backoff, posts anyway after ~36 min) — otherwise it lands between the
  delegating run's own steps. The delegate tool defaults to `ask`, and a
  headless run drops `ask` tools — so the child gets it back through
  `runHeadlessAgent({ approvedTools })` → `headlessApproved`: the parent's call
  only executed past its permission check, and that consent carries down
  (never over `off`, never to other tools, withheld at the depth cap).
  Triggers, tasks and messenger replies inherit nothing, so they lose it.
  **A worker can run on a paired computer** (`runner: { kind: "host", deviceId }`,
  `sub-agents/host-runs.ts`; agent-orchestrator.md S5): a run is the existing signed
  `acp_send`, started in the claim's transaction, never charged. A busy computer is not a
  failure: the run goes back to the head of its line and `retryHostRunStart` tries again, so the messages
  behind it do not meet the same refusal. Only a spent call budget counts toward `HOST_START_MAX_ATTEMPTS`; a turn
  holding the session (`holdsSession`) does not, the run polls every 30 s until it ends. A worker run's stop sends
  `acp_cancel` with `keepQueue` (signed; the core copies it into the command) so the worker's other queued messages
  survive; every other Stop leaves it out and the desktop drops what it queued.
  `functions.ts` and `acp/lib/finish.ts` load each other lazily, never statically.
- **A child asks at least as much as the chat that started it** (`chat/tool-permissions.ts#modeOfThread`, `chat/lib/lead-mode.ts`): its thread is
  `supervised` while its lead, or one above it, is, read live over the `subagent` links and never copied. That one read covers a run
  (`leadThreadId`), a resume, the owner typing in the child's chat, an MCP app there, and the setter, which refuses a wider mode
  (`SUPERVISED_BY_LEAD`). A one-shot child then pauses on each tool; a worker or an eval's child loses those tools and is told so. The consent for
  the first delegation does not carry down (`headlessApproved`): nesting asks again. `auto` and `full` never reach a child. A worker on a
  computer keeps the computer's own approvals, and the servers its agent calls through the backend ask (`threadModeForApp`). A new way to start a child passes `leadThreadId`.
- **The lead may wait** (`chat/tools/wait-for-sub-agents.ts`, `waits.ts`): added beside the delegate tools of a
  non-headless run with a thread; bounded per call and per run and by `wait-slots.ts` (root-shard claims: one
  waiting reply per user, 5 overall), ended early by a Stop or a run waiting on a person (`needs_answer` for a child's question, `needs_approval` otherwise). A saved wait answer records
  the reply that took each result (`resultTakenBy`); the post check marks it delivered (`resultTakenAt`) only when
  that reply ends well, and posts it when it was stopped or failed. A person's pause (`chat/run-pause.ts`) ends a wait in flight
  (`paused`); while the lead is held, the post check waits BEFORE it looks at that reply, or a paused reply reads as live
  and spends an attempt at every look. Never enqueue a job a waiter depends on onto
  `jobs`. [reference](../../../docs/agents/sub-agents.md).
- **A one-shot run can wait on an approval request** (`awaiting`, `markRunAwaiting`): it keeps its fan-out slot,
  and its deadline (`reapAt`) is the request's own expiry, when its reaper (`reapRun`, `oneShotReapDue`) fails it with
  `SUB_AGENT_APPROVAL_EXPIRED_MESSAGE`. A waiting run counts as active: a parent's Stop ends it, and every one-shot end
  denies the run's own open requests (`closeChildApprovals`, waited or not) and, when no request is left open on the child's thread, clears whatever
  `awaitingInput` it holds, a `"question"` too, decided from the open rows alone, never from the child's latest turn (a question the
  owner was asked in the child's own chat has its own open row, so it stays); `markRunAwaiting` closes the requests of a
  run that ended while recording them, or whose requests a later message moved past. Once a run has waited the beat watch
  stops (its continuation does not beat); `reapOverdueWaits` in `shardSweeps()` reaps an `awaiting` run whose reaper
  was lost (`by_status_and_reapAt`).
- **The owner answers a waiting run on the CHILD's thread** (`respondToToolApproval`):
  `claimToolApproval` refuses while the run is queued/running (`SUB_AGENT_STILL_WORKING`), once it ended (also for a
  request it closed, `SUB_AGENT_RUN_ENDED_BY`), and refuses `hour`/`today` (a headless child never reads timed grants).
  `resumeClaimedRun` → `resumeRunForAnswer` flips the run to `running` in the claim's transaction, before the stream and
  the job. The continuation stops at its next step once the run stops (`shouldRunStop` in its `stopWhen`) and hands its end back
  (`settleSubAgentRun`): every write is bound to the resume it runs under (`resumedWith` = that resume's `reapAt`), so a
  further pause waits again and an end finishes the run once (`completeResumedRun`) only while that resume is current;
  a failed write is scheduled again, bound the same way. A continuation that already settled is not ended by a later
  error. A resumed run ended from outside (a Stop, the reaper) also stops its live continuation stream at once
  (`liveContinuationOf`: the stream keyed on the run's `resumedBy` approval id, read exactly; `stopActiveForThread` with
  `onlyNamed`), so a tool in it gets the abort; only that stream and its goal.
- **The parent conversation shows a waiting child's requests** (`listSubAgentApprovals`, the card's `SubAgentApprovals`):
  the parent's owner only (NOT_FOUND otherwise, a locked parent needs its proof), bounded, with a locked child left out
  (its owner unlocks the child to answer). It admits the parent and every child, so it reads each child's latest turn
  through a reader keyed on that child (`admittedThreadMessages`): the guarded `ctx.db` would hand it the parent's rows. The card answers through `respondToToolApproval` on the child's thread (a child's own `askUser` question, listed whole with `question` set and no truncated `input`, through `answerAskUser` on the child's thread, with no files; each request carries `othersOpen`, the run's other open requests: an answer resumes the run, so those close unanswered and the card says so), so the
  claim above decides, and it offers no allow for a period.
- **A one-shot child pauses on an `ask` tool** (`pauseForApproval`), whatever started its chain; an eval's chain and
  workers drop `ask` tools. It is given the QUESTION tool (`askUser`) only in a chain the owner's own chat turn started
  (`chainMayAskQuestions`: no `chainSource`, origin `lead`, read from the claim and again from the snapshot at a resume);
  a child of a task, trigger or messenger reply pauses on tools as before and never asks. A task or trigger has at most one child waiting on its first request (`chainWaitProblem`,
  `chainPauseProblem`). `recordPendingToolApprovals` moves the run to waiting (`markRunAwaiting`) BEFORE anything is
  sent, so a refused pause sends nothing. A pause, first or continued, is bound to its resume, so a late write never
  re-opens an answered run, and never overwrites a `"question"` the child thread waits on. A nested result waits while its
  parent's one-shot run goes, and that run's end posts it (`releaseHeldResults`). The rules, sources and exceptions:
  [reference](../../../docs/agents/sub-agents.md).
- **Lifecycle** ([reference](../../../docs/agents/sub-agents.md)): a send in a child ends its moved-past waits
  (`afterOwnerMessage`); a hard delete sets `deletingAt` and ends the thread's runs (`endSubAgentRunsOfDeletedThread`).
- **Roles** (`roles.ts` rules, `role-settings.ts` reads): a model, mode, effort and instructions per kind of delegated
  work, on `userSettings.subAgentRoles` (`setSubAgentRole`, never `updateUserSettings`), overridden field by field by
  `projects.subAgentRoles` (`setProjectSubAgentRole`: the owner only, as `updateProject` and the rule files,
  `projectWithEditableSettings`). A role is on only with a model. `createRun` resolves a named role
  BEFORE admission charges anything and refuses a role with no model or one `roleModelRefusal` refuses for THIS user
  (the sub-agent rule, model filters, the model and provider lists of the chat's organization, paid plan or key, their own enabled server-side custom endpoint; saves check the
  same, less the organization): never pick another model instead. A worker on a computer skips the model checks: it runs on its coding agent. Only the user's backup model still applies on a gateway failure, as for
  every run. The run keeps the resolved role on its row (a worker copies its first run's), and `execute.ts` re-checks
  the model (a worker's thread model too), so a settings change never reaches a running role. A host worker gets the
  role's instructions ahead of the task (`host-runs.ts`). Instructions from another user's project are labelled as
  its owner's (`instructionsBy`), never the user's. Instructions saved from a sign-in not the owner's own get
  `instructionsByOthers` (server-set, sticky; a project's in `subAgentRolesByOthers`); a run on them or a project owner's marks the lead chain
  (`roleInstructionsByOthers`). A role below the lead takes the lead's project (`delegationProjectId`). The lead's
  catalog (`buildRoleCatalog`: names, scopes, modes, never the instructions) is added only when the run has the delegate tool (`chat/execute.ts`);
  `loadRunContext` reads it only when asked (`roleCatalog: true`). It leaves out a role `roleModelRefusal` refuses for
  the running user, since `createRun` would refuse it.
- **A lead on a computer** (`computerLeadProblem`; `acp/own-tools.ts#start_worker`) is a chat of a coding agent: a tool call there starts only so many workers a turn, only in the turn it was admitted in (`fromComputer`), none from a worker's chat; a cloud worker of it gets `PUBLIC_LOOKUP_TOOLS` alone and no profile (`leadOnComputer`, copied to every run). A result waits for the end of a computer turn, which releases it.
- **What may still start** — `readDelegationRoom` (the `checkLimits` tool) answers from the admission's own checks (`admitDelegator`, `oneShotCaps`,
  `subAgentCapProblem`) and charges nothing. A new reason to refuse a start goes in one of them, not beside the charge. A tool list that names a
  delegate tool keeps `checkLimits` (`applyToolAllowlist`); a bot's or a task's own selection is not widened.
- **Another model asks first** (`delegation-model.ts`, `needsApproval` of the delegate tool): a delegation whose role or skill runs on
  another model than the reply asks in every mode, a timed allow included, unless `userSettings.askBeforeOtherModel` is `false` (never from
  an impersonated session or a grant). The model is the one `execute.ts` picks; change both together. A headless run is not asked.
