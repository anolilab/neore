# PROJECT NOTES — AGENT NOTES

Notes and decisions the members of an organization project share, with a level per member that the project owner sets. This
folder stores them, decides access and erases them; nothing here puts a note in a run yet (no prompt, no agent tool). The page
is `apps/web/src/features/projects/components/project-team-notes.tsx`, a section of the Edit Project dialog of an organization
project; its two list queries are `NEVER_LIVE`.

## INVARIANTS

- **Three small `.global()` tables**, not rows of `memories`: `projectNotes` (one capped row per note or decision),
  `projectNoteState` (the switch, default level and a `revision`, one row per project) and `projectNoteGrants` (a member's level).
  Reflection, decay and retrieval of memory never see them; a source check (`gdpr.test.ts`) fails if a `memory/` file names them.
  Never a `defineMigration` on them (it does not reach `.global()`); a new field stays optional.
- **`noteAccessOf` (`access.ts`) is the only place a level is decided**, on the primary at each use, never from the session or a
  cache. `hidden` answers like a project with no notes (`null` from a list, NOT_FOUND from a write, the same words). The owner of
  an organization project always has `edit` and `manage`; a member gets their grant (only for the same organization and the
  `member` row's `_id` it was set for, so a member removed and added again does not get an old level back) or the state's default;
  an organization role and a platform admin are nothing special. A state that is absent, off, marked `deletingAt`, or whose
  organization or owner copy differs from the project's serves nobody.
- **The rows' `ownerId`, `authorId` and `organizationId` are copies** for erasure, merge and the policy. They never decide access.
  RLS (`lib/rls/policies.ts`) lets a person read their own rows and the owner theirs, and refuses every client write: all writes
  are `systemDb` writes after `noteAccessOf`. A new importer of `systemDb` is listed in `rls.guard.test.ts`.
- **Read access, then write.** A `.global()` write does not roll back: a mutation reads the level first, writes last, and takes
  an insert back when the project went meanwhile (`createNoteRow`).
- **Levels**: hidden (nothing), read (active rows), suggest (read, plus their own suggestions), edit (create; change and retire
  only their own; replace only their own decision; accept and reject suggestions), owner (everything, the switch and the levels).
  An author may retire their own row at any level that still reaches the project. An active decision is never changed: retire it
  or write a newer one that replaces it (`supersedesId`: the new row first, then the old one retired; a reader treats a row an
  ACTIVE newer one names as replaced).
- **Suggestions** (`suggestions.ts`) are `suggested` rows: listed to their author, `edit` and the owner, never in a run. A change
  to another person's row is a suggestion that names it (`supersedesId`), so a second person sees it: an accept names the versions
  read of both rows, and a member who is not the owner cannot accept their own replacement of someone else's row. A conditional
  write that did not apply to a `suggested` row is a CONFLICT, never success: an accept may have made it active.
- **Only the author or the owner is named on a row** (`actorStamp`): an erased account is found by `authorId` and `ownerId`, so
  an accept or reject by anyone else writes "" in `updatedById`/`retiredById`; who did it is in the `project_notes.write` log.
- **Text** (`text.ts`, for every write): hidden characters (tag block, variation selectors, zero width, bidi) removed, other
  control characters, the block's own frame text and any secret (`containsSecret`) REFUSED with a `data.code` (`limits.ts`),
  never redacted; byte caps; the clean text is what is stored. Logs carry ids, level and sizes, never text.
- **Caps** (`limits.ts`): 120 active rows, 40 decisions, 3 standing, 60 suggested (5 a person). Checked by one indexed read before
  the insert and soft under a race (nothing locks). `count()` scans the table: do not use it.
- **Budget**: a Worker invocation has 50 `.global()` statements (a read one, a write two). Every write path is planned at 25 or
  fewer and measured in `notes.test.ts` (a member's create is 16, a replace 22, the owner's first write 16). `revision` is bumped by
  a `patchIf` on its old value before the write and again after it; a bump that finds it moved counts as done (no retry: a
  `.global()` `patchIf` retries up to 16 rounds uncapped, `docs/agents/lunora-upstream.md`).
- **Erasure** (`gdpr.ts`, paged by `ERASE_PAGE`, under 25 statements a call, safe to run twice): a project delete marks the state row,
  deletes the project, queues `eraseProjectNotes`; the daily `sweepUnfinishedProjectNoteErasures` finishes one a failure left. An
  account erase (`deleteUserProjectNotes`, a deletion-workflow step after the projects) removes the rows of projects they owned by
  `ownerId`, their grants, and for what they wrote elsewhere deletes suggestions and the rows they retired (text included; retiring
  pulls a note from readers, erasing the account removes it) and sets `authorId: ""`, `authorGone: true` on accepted rows (text stays; `patch` refuses `undefined` and `null` reads back as `null`, so `""`, never a `replace`). Nothing
  here changes a row's `updatedById` or `retiredById` except an author or the owner, so clearing them on the author's row suffices.
- **Moves**: a project that changed organization serves nothing until its owner turns the notes on again, which rewrites the state
  row and queues `restampProjectNotes` (pages of 10) for the rows' copies. Grants of the old organization are ignored.
- **Account merge** re-points every column that names the guest in a step of its own (`merge.ts`, `reassignProjectNoteRowsPage`, phase
  `notes` after `follows`), a page a call under 25 statements: the table loop of `reassignGlobalRows` reads every listed table on every
  call and has no room for more (`GLOBAL_CALL_QUERIES`), so these tables are in `GLOBAL_USER_TABLES_NOT_REASSIGNED`. Where the new
  account already holds a grant on a project, its grant wins and the guest's is dropped.
- The export (`export.ts`, apart from `gdpr.ts` so the project delete does not import `projects/functions`) holds only what the
  person wrote. `storeProjectNotesExport` reads it a page at a time and stores one object under the run's prefix: retired rows keep what a
  person wrote past any cap on active ones, so it can pass what a workflow step's result or the file step's dispatch body carries.

## STILL TO BUILD

Reading notes into a run, the agent's proposals, the grant prune on member removal, and the orphan sweep (a deleted
organization's rows).
