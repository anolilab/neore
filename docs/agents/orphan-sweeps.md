# Orphan sweeps — how to read the counts, switch one on, and tell that it is finished

An orphan is a row whose parent is gone: a team of a deleted organization, a run of a deleted task. The code that deletes a parent now deletes
what hangs on it, so a sweep exists only for what was left before that code, and for a queue message that never arrived. Every sweep follows
the same rules (`backend/lunora/lib/orphan-sweep.ts`):

- It **counts and deletes nothing** until its own switch is `true` or `1`. Unset, or anything else, is off. The switch is read when a page
  runs, not when the sweep was queued, so setting it back to off stops a pass at its next page.
- A row is an orphan only when its parent is **absent from the primary**, and the parent is read **again right before the delete**. A read
  that fails or times out keeps the row and counts it in `skipped`; it is never taken for "absent".
- A row **younger than one day** is never touched, whatever its parent looks like: it can be written moments before its parent is visible.
- Nothing "looks unused": a row is taken only for an absent parent.

| Sweep                                        | Switch                         | Where                                                                       | Runs                                         |
| -------------------------------------------- | ------------------------------ | --------------------------------------------------------------------------- | -------------------------------------------- |
| Teams of deleted organizations, team settings of deleted teams | `ORPHAN_TEAMS_SWEEP_DELETE` | `auth/organization-teams-sweep.ts` (`sweepOrphanedOrganizationTeams`) | daily on the root shard (`crons.ts`), a page a run, chained |

| Rows that outlived their parent on a user's shard (below) | `ORPHAN_ROWS_SWEEP_DELETE` | `lib/orphan-backfill.ts` (`dispatchOrphanBackfill` on root, `sweepOrphansOfShard` on each shard) | every ten minutes a few shards of the census, dormant ones too (10 a run: a round takes shards ÷ 1,440 days); a round a week once it is clean |

| Organizations that have no member | `ORPHAN_ORGANIZATIONS_SWEEP_DELETE` (its own, never the one above) | `auth/organizations-without-member-sweep.ts` (`sweepOrganizationsWithoutMember`) | daily on the root shard, 4 organizations a page |
The switches are in `backend/lunora/env.ts`, `lib/env-validation.ts` and the pass-through list of `alchemy.run.ts`; a switch missing from the
last cannot reach the Worker.

## Reading the counts

When a pass over a table ends, the sweep logs one line, `An orphan sweep counted a table`, with these fields and nothing else (no id, no
content):

| Field | Meaning |
| --- | --- |
| `table` | The table the line is about. |
| `examined` | Rows read in the pass. |
| `orphans` | Rows whose parent was absent and that are more than a day old; while the switch is on, the ones that were deleted. |
| `oldestOrphanAgeMs`, `newestOrphanAgeMs` | Age of the oldest and of the newest orphan, from the row's creation time; `null` when there is none. |
| `skipped` | Rows kept because a parent could not be read, at the page or when it was asked again before a delete. A pass with `skipped` above 0 is not complete: never read `orphans: 0` without `skipped: 0`. |

**The age is the age of the row, not of the moment it became an orphan.** A team made a year ago whose organization is deleted tomorrow by
code that forgets the team is an "old" orphan by this measure, and no warning comes. So read the counts in this order:

1. **The count from day to day, first.** With the switch off a backlog stays the same or shrinks (a deleted parent adds nothing, and
   a parent that is found again takes its rows off the count). A count that **grows** is a leak, whatever the ages say: a fix does not work, or the
   sweep's idea of the parent is wrong. Compare the totals of at least three counting rounds before switching on: rounds that show the same `reported`, which the first three, a day apart, give you (a round over a large census takes shards ÷ 1,440 days, so the first rounds may overlap days).
2. **The newest age, second.** The sweep logs a **warning** (`An orphan sweep found an orphan younger than a week`) whenever the newest orphan is
   younger than seven days: it was made by the code that runs now. A backlog of older leftovers does not warn, so the warning proves a leak when it
   comes and proves nothing when it is missing. On an installation that started after the fixes every count is `orphans: 0`.

## Switching on

1. Read the counts (the logs of the worker, search for `orphan sweep`) for at least three days: the same or a smaller number every day, and no warning.
2. Set the switch of that sweep to `true` (a deploy variable; see `alchemy.run.ts`) and deploy. The next scheduled run deletes, pages as small
   as the table's own erasure (`auth/organization-teams-erase.ts`: a team a run, its members first).
3. Set it back to off, or remove it, to stop: a running pass stops at its next page.

## Finished

A periodic sweep (teams) has no end: it runs every day. It is finished with its backlog when a pass logs `orphans: 0` and `skipped: 0` for
both of its tables after the switch was on.

## The shard backfill

`lib/orphan-backfill.ts` walks the census (`shardActivity`), `SHARDS_PER_RUN` shards every ten minutes, so no shard is woken together with
all the others. A shard's pass walks these kinds a page at a time, and a row counts only when its parent is absent from the primary:

| Kind | Parent | Deleted through |
| --- | --- | --- |
| `taskRuns` | a task | `tasks/gdpr.ts#deleteRowsOfTask`, `coding-agents/gdpr.ts#deleteCodingAgentRunsOfTask` |
| `codingAgentRuns` | its task, or its chat when it has none | `deleteCodingAgentRunsOfTask`, `deleteCodingAgentRunsOfThread` |
| `acpSessions`, `acpHandoffWork` | a chat | the chat's own cascade, after the sessions and worktrees are recorded as gone |
| `browserSessions`, `sandboxSessions`, `knowledgeCollectionLinks` | a chat | each module's `...OfThread` cascade |
| `workflowExecutions` (with its steps) | a workflow (`projects`, global) | `workflow/gdpr.ts#eraseWorkflowRowsOfProject` |
| `workflowVersions` — **periodic** | a workflow (`projects`, global) | the same |

Not here: `skillInvocations`, because its `threadId` can name another person's chat, whose row is on the owner's shard, so a local miss proves
nothing; it goes with the account. `workflowVersions` of a collaborator are written on their shard, and the project's
delete cannot reach it from a mutation, so it stays periodic: a shard with its marker still walks that kind in every later round. `workflowPresence` is not here: `workflow/presence.ts#cleanupStalePresence` deletes the rows past their heartbeat on every shard housekeeping visits, whatever the project; a dormant shard's wait for its account.

- A shard with an erasure, or a merge or an import that is still young enough to be alive (`MERGE_MARKER_MAX_AGE_MS`, the rule of
  `lib/account-moves.ts`), is skipped whole (`shardBusy` in the counts): a copied row can keep its old creation time and arrive before its
  parent. A move that was given up does not make a shard busy for ever. It is asked at the start of a pass, before every cascade, and before a marker.
- A cascade deletes every row of the absent parent, young ones included: the day's wait is decided on the rows that name the parent, and a parent
  that is still absent a day after one of its rows was written does not come back.
- **The walk.** The census is paged by `_id`, which never moves (`lastActiveAt` does, and a person who is active during a round would be
  sent again and again), so every shard is sent once per round and `reported` can reach `dispatched`.
- **Page sizes** are per kind and no larger than the cascade's own page for the same rows: 20 task runs, coding-agent runs, acp sessions and
  hand-offs, 5 workflow runs and 5 versions, 25 browser and sandbox sessions, 50 knowledge links. A counting page is only that read: at most
  about 20 coding-agent runs (a log and a diff of up to 256 KB each) or 5 workflow runs (a graph and a result of up to 512 KB each), a few
  megabytes, one mutation of the shard at a time.
- **A deleting page is that page plus its cascades**, in one mutation. The kinds whose cascade page already reads up to half of what a transaction
  may (task runs, coding-agent runs, workflow runs and versions: their modules sized them for 32 MiB) run **one** cascade a page; the kinds of small rows
  (acp, browser, sandbox, knowledge links) run two. So the largest deleting page is 20 coding-agent runs read plus one cascade page of 20, or 5
  workflow runs read plus one cascade page of 5 runs and 60 steps: well under the 32 MiB a transaction may read.
- **Rounds.** A counting round has no marker, so every one walks every kind and the counts of one day can be set against the next: the first
  three rounds start a day after the last ended, the rest a week after. A deleting round that skipped or left something starts again after a day;
  a clean one waits a week and then walks only the periodic kinds.
- **Reading the totals.** The root logs one `An orphan sweep counted a table` line per kind when every shard has reported, and `An orphan
  backfill round finished` with `shards`, `reported` and `notDone` (shards whose pass skipped a row, stopped, was busy or left something).
- **A large backlog takes several rounds.** A deleting page runs the cascade of at most two parents, and a shard's deleting pass repeats at most
  ten times, so `notDone` above 0 is normal until the backlog is gone, round after round.
- **Finished** when a deleting round logs `notDone: 0`; the next rounds, weekly, walk only the periodic kinds. A shard that is done has its
  `orphan-backfill-marker` claim (the deleting stage only); one that skipped a row has none, because it was never complete.

## Organizations that have no member

`auth/organizations-without-member-sweep.ts` is for the organizations that accounts erased before `gdpr/steps/organization-of-erased-member.ts`
left behind: a name, a logo, a billing address and settings, and nobody to read them. **The owner decides on these**, so the sweep has a switch of
its own, `ORPHAN_ORGANIZATIONS_SWEEP_DELETE`, never the one of the other sweeps, and counts until it is `true` or `1`.

- A candidate is an organization with **no member, read from the primary, and more than seven days old** (an organization is created before its
  owner's member row). A member read that fails counts as `skipped`, never as "no member".
- Each candidate is put to the same question the look of an erased account asks, through **one function both use**
  (`organizationVerdict`), so the count cannot drift from what the look does: kept with a code (`open_invitation`, `pending_joiner`,
  `live_subscription`, `unreadable_row`), or erased.
- **Reading it.** One daily run logs `An orphan sweep counted a table` for `organizationsWithoutMember` (`examined`: organizations; `orphans`:
  those the look **would erase**) and `Organizations without a member, by what the look would do` with `withoutMember`, `keeps` per code,
  `wouldGo` and `switchOn`. Set `wouldGo` against the day before like the other counts: a number that grows is organizations that lose their last
  member without the look catching them. There is no age warning here: a candidate is more than a week old by construction, so the trend is the only sign.
- **Switching on** queues the look (`origin: "sweep"`) for an organization that goes and still has no member when asked again, at most four
  a page (a page is four organizations: each with no member costs about ten `.global()` statements, and a run keeps to 50). The look asks the
  switch **itself, at both its steps**, so turning it off stops a queued one before it deletes; a look that finds the row gone with its saved row
  always finishes, whatever the switch says. Everything else in the look is as for an erased account: two steps, the saved row, the put-back,
  the late looks.
- **Finished** when `wouldGo` is 0 and the look has run for what was queued: the next day's line reads `wouldGo: 0`.
