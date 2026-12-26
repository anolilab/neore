# SHARING HISTORY — AGENT NOTES

The rules for working in `backend/lunora/sharing-history/` (`sharingEvents`: who shared, unshared or changed access).

## WHAT IT IS

- One small immutable `.global()` row per effect: `kind` (`events.ts`; the schema column spells the same list, `history.test.ts` pins them), `itemKind`, `itemId`, `ownerId`, `actorId`, optional `subjectId`, levels, `organizationId`, `at`. B1 writes the thread kinds; the skill, rule-file and proposal kinds are in the enum for later writers.
- **Ids and fixed words only.** No name, title, e-mail address, token (or its hash), IP or text, ever: a column that could hold free text does not belong here. An invite has no subject (the invitee has no account yet); the person appears on `thread.invite_accepted`. `viaAdmin` says an administrator acted as the person, never which one.
- What is shared NOW is `shared-items/`: a new way to share adds its event here and its source there.
- Not the admin trail: `auditLog` stays the record for investigations. This is a convenience for the people involved.

## WRITING

- `recordSharingEvent` (`record.ts`) is the one insert, past RLS (`systemDb`: a `system` event has no session to own it). Call it AFTER the effect, in the same mutation, once per real change: not for a no-op, not on an early return, never twice for one effect.
- A `.global()` effect and its row are not one transaction. If the insert throws the mutation fails and logs `sharing.event_write_failed`; the effect may already be in D1. The history can miss an event and never records one that did not happen. Keep every caller's effect guarded or idempotent.
- Each call is one `.global()` write: 2 statements of the invocation's 50. `revokeOrgShare` adds them to the count it returns; a new caller on a budgeted path counts them too.
- An end nobody chose (lock, trash, delete, refile) is `actorId: "system"` (`SYSTEM_ACTOR`). The erasure of an account passes `record: false` to `revokeOrgShare`: its rows are pseudonymised by the erase step, not added to.
- Internal mutations have no session: the caller passes `actorId` and `viaAdmin` (`viaAdminOf(ctx.user)`).
- The public link is logged in `agent/threads.ts#updateThreadVisibility`, where the flag is written (both `toggleThreadVisibility` and `chat_functions.updateThreadVisibility` call it). The org share ends are logged in `revokeOrgShare`. Ends the share jobs do directly (member removal's prune, the sweeps, the organization's erase) delete rows without a history row.

## READING AND RLS

- Policed: a person reads the rows where they are actor, subject or owner; nothing is changed or deleted through a client. A per-person thread grant event carries NO `organizationId`.
- `functions.ts#listSharingHistory` has four views. `mine` and `thread` read through the guarded `ctx.db`; `organization` (owner of the ACTIVE organization, role re-read on the primary) and `project` (`mayEditProject`) prove the role, then read by their index through `systemDb`.
- Paging is `page.ts`: every source is read newest first by `(at, _id)` after one shared bound, then merged; never page a view another way.
- A response is built field by field. Names are resolved at read time; an item's title only when the viewer can still read the item (`titles.ts`; a skill's row is charged whole, so it names a bounded number). Plain refetches only (`NEVER_LIVE`): the rows are written on other shards.

## ERASURE, EXPORT, RETENTION

- Account erasure PSEUDONYMISES (`gdpr.ts#anonymiseSharingEventsBatch`, a deletion workflow step after the final snapshot drain): the id becomes `deleted-user`; a row with no live person left (`system` and the marker count as none) is deleted. Minimisation inside the retention period, not erasure of the event.
- Export: rows where the person is actor or subject, the other party only as "another member" (`collectSharingHistory`).
- Retention: 12 months (`SHARING_EVENT_RETENTION_MS`), deleted by the daily `sweepExpiredSharingEvents`, a page and one row at a time. A deleted organization's rows go through its queued erase (`queueOrganizationSharingEventsErase`).
- A merge moves all three person columns (`GLOBAL_USER_COLUMNS`).
