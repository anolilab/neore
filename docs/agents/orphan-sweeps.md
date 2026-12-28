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
| `skipped` | Rows kept because the parent could not be read. A pass with `skipped` above 0 is not complete. |

**The newest age is the number to read first.** The sweeps exist for what the earlier code left. An orphan that is only days old was made by
the code that runs now, so a fix does not work, or the sweep's idea of the parent is wrong. The sweep logs that line as a **warning**
(`An orphan sweep found an orphan younger than a week`) whenever the newest orphan is younger than seven days. An installation that started
after the fixes has `orphans: 0` everywhere; anything above 0 there is a leak to find, not a backlog to delete.

## Switching on

1. Read the counts (the logs of the worker, search for `orphan sweep`). With `orphans` above 0 and no warning, the numbers are old leftovers.
2. Set the switch of that sweep to `true` (a deploy variable; see `alchemy.run.ts`) and deploy. The next scheduled run deletes, pages as small
   as the table's own erasure (`auth/organization-teams-erase.ts`: a team a run, its members first).
3. Set it back to off, or remove it, to stop: a running pass stops at its next page.

## Finished

A periodic sweep (teams) has no end: it runs every day. It is finished with its backlog when a pass logs `orphans: 0` and `skipped: 0` for
both of its tables after the switch was on.
