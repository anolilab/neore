# USAGE — AGENT NOTES

## INVARIANTS

- **A reply's total is never lost to a project read** — a failed project
  read still records the total and skill rows; only the `__project__` row is
  best-effort, after `RECORD_RETRY`'s bounded retries. Both paths that read a
  project (`recordReplyUsage`, `forwardReplyUsage`) catch that read, record or
  forward the total first, and retry only the project. A side question reads
  no usage at all: it books `forwardReplyUsage` on the thread's shard. A new
  path that reads a project must keep this, with a test that fails the read.
  (Booking a record from an action stays best-effort, logged and never raised:
  `usage/schedule.ts`, and the side question's own booking in `chat/aside.ts`.)
- **Usage rollup** (`backend/lunora/usage/`) — the usage page's heatmap and
  per-skill breakdown read `usageDaily`, never messages. EVERY run path records
  through `usage/schedule.ts#scheduleReplyUsage` (afterRun, `runHeadlessAgent`,
  the Daily Brief) — a new run path that skips it is missing from the page.
  A side question is the one exception: it books `forwardReplyUsage` itself.
  A reply is keyed on its FIRST reply row id in `usageReplies`, which both
  the live record and the one-shot backfill (`usage/backfill.ts`) check, so
  redelivery and backfill/live overlap count once; the backfill's reply
  grouping (`backfill-logic.ts#groupReplies`) must keep matching what one run
  saves, or its keys stop lining up with the live ones. Keys are pruned only
  after the user's backfill is done.
- **Project rows** — a reply in a thread with a project also adds a
  `__project__` row (`projectKey` = project id), read when `recordReplyUsage`
  lands through `threadProject` (a sub-agent's or worker's thread: its lead's
  project, via `subAgentRuns`) and `readableAttribution` (only a project the
  user can open: no access files none, a failed read throws). A shared thread's
  record (and a side question's) goes through `forwardReplyUsage`, which reads
  the project on the thread's shard and passes it on as `threadAttribution`,
  checked again when the record lands. On a failed project read the
  record counts the reply at once without its project
  (`usageReplies.withoutProject`) and retries the project alone
  (`RECORD_RETRY`); a forward sends the total (`projectUnread`) and retries
  its read (`projectRetry`). A retry files the project once and clears the
  mark. A retry's record (`retry`) with no key counts the reply only within a
  day (`RETRY_COUNTS_WITHIN_MS`; keys are pruned after two); past that it notes
  its project on the key (`awaitingTotal`) for a first record still to come.
  Replies outside a project write none: "No project" is total − projects.
- **Thinking tokens** — `usageDaily.reasoningTokens` is the thinking part of `tokens`, summed over the replies of a day that
  reported it, and UNSET (never 0) while none did: a provider that sends no breakdown is unknown. It rides the record
  (`ReplyUsageArgs`, `recordReplyUsage`, `forwardReplyUsage`) into the total, skill and project rows, the account export and the usage page (`getActivityHeatmap`, `getSkillBreakdown`,
  `getProjectBreakdown`). The backfill carries it for accounts it has not finished; it does not go back over a finished one. The
  organization ledger does not carry it.
- **What is left** — `lib/limit-state.ts#readLimitState` is the one read of a limit; `getDailyLimits` (the app, `GET /usage`) and the `checkLimits`
  tool use it. `checkLimits` (`chat/tools/check-limits.ts`, `run-limits.ts`) reads for the run's own `userId`, whom its tools charge, and asks the
  CHARGE's own code: `readDailyLimitUser` (images), `roundQuotaKeys` (rounds), `readDelegationRoom` and `readCodingAgentStanding` (admission without
  the charge), `toolLimitKey` (video, music, sandbox, browser: counted on the shard the RUN is on), `readChargedCredits`. A new limit a tool
  or a delegation spends joins there, through the function its charge calls. Read, never charge and refund. A source that fails is `unknown`, never 0 or
  unlimited. Numbers only in a chat the person alone reads (`ownNumbersRefusal`, a sub-agent's leads included) and only in their own turn; elsewhere
  `withoutNumbers`, at the save and for a later reader too (`private-tool-results.ts`). Chat replies and sub-agents send the gateway no organization, so
  `memberCredits` pays for none of them: the tool says so. A coding agent's own plan stays on the computer (`apps/desktop/src/acp/quota.ts`).
- **Run analytics** (`run-analytics.ts`, `run-analytics-logic.ts`) — opt-in, off by default: a run is told to product analytics only with
  the person's stored choice (`gdpr/consent.ts`) and while its organization's telemetry is not off, both read by the job that sends
  (`mayMeasure`), so a later withdrawal or deletion still holds. Every run path calls `reportRunEnd` once, where the run ENDS; a pause is
  not an end, and nothing after the call may report the run again. It does not wait for the scheduler. A run that pauses for an answer hands its name and tokens on in the snapshot
  (`ToolRunConfig.measured`, `chat/lib/measured-run.ts`). All rounds of a headless goal are one run; each speaker of a group turn is one.
  A run that waited out a limit or whose worker died is reported where its saved steps are booked (`recordPausedRunUsage`). Not reported: a
  run refused before its model call was set up, an approval nobody answered, a run whose worker died and that cannot be resumed.
  A headless caller names itself (`feature`, required). A new event or property goes in `run-analytics-logic.ts`; never a prompt, title,
  id, file name or a model outside the catalogue. The person is `analyticsIdOf(userId)`, which account deletion erases: never change the hash.
- **Erasure and export** — the export's steps, budgets and retries are documented
  once, in `gdpr/README.md` (account deletion and the usage export). Keep the rules
  here to what a change to `usage/` must keep: deletion checks on every write
  (`deletionUnderwayOnPrimary`), primary reads for the pieces, the backfill
  fingerprint and the file record, and erasure of a run's pieces and usage object.
- **Project usage starts at deploy** — only replies recorded live are filed
  under a project. Older usage, and any reply the totals backfill counted,
  shows under "No project" until the project-history backfill ships (a later
  part). Do not file a project row for a reply the live record did not count.
- **Organization view releases whole cohort-weeks** — every number
  `getOrganizationProjectUsage` returns is a sum of cells (one cohort's closed
  UTC week, Monday to Monday), each shown only when every member of the cohort
  was active that week, and a project named only with five members
  (`releaseCells`). A sealed cohort (`sealedCohortsOf`) that lost a member shows
  with the members it has (owner's decision, 2026-11-23), never with fewer than
  three (`MIN_MEMBERS_SHORT_COHORT`: a member reading two would subtract their
  own spend); one with a member being erased is withheld. A closed week must never change: an organization
  row is written only within `ORGANIZATION_RECORD_LATE_MS` of its reply, and
  the view ends that long (and a margin) before now. A new write to
  `usageOrganizationReplies` keeps both. A guest merge moves older rows only
  with the guest's own cohort (`handOverOrganizationContributors`, the merge's
  first, lease-checked `contributors` phase, runs before the copy); where the
  account already has an entry, the guest's goes. Every
  guest row still moves: an older one that cannot join the guest's cohort is
  held (`heldFrom`), kept for export and erasure until retention prunes it, and
  never read by the view or the reconcile; the hold is decided at a row's
  first import, and the clear's re-import keeps it. A marked entry
  (`mergedFrom`) withholds its cohort and blocks re-booking the guest until
  the merge's `global` step settles it, after its clear emptied the guest's
  shard; a merge that never gets there keeps the mark.
