# PROJECT NOTES — AGENT NOTES

Notes and decisions the members of an organization project share, with a level per member that the project owner sets. This
folder stores them, decides access, puts them in a run's prompt and erases them; no agent tool writes one. The page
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
- **Clean-up** (`sweep.ts`): a membership change queues `pruneProjectNoteGrants` for the organization (from `auth.ts`,
  `auth/hooks.ts`, `auth/gdpr.ts`). `sweepProjectNotes` repairs what no event reached, daily over everything and, from shard
  housekeeping (`sweepOwnProjectNotes`), daily over an owner's rows: a gone member's grants and waiting suggestions, rows of a
  gone project, a replaced row whose second write failed (only while its replacement is active, and old enough).
  A grant of an organization the project LEFT is ignored and kept `STALE_GRANT_KEEP_MS` after the last move, so a project moved
  back soon still finds a `hidden`; then it goes. A suggestion whose organization copy is not the project's stays. Writes go on
  meanwhile: a suggestion is claimed before its delete, `setMemberLevel` never rewrites an earlier membership's grant row, and a
  replaced row is retired only in the version its replacement was made from (`replacedVersion`). Neither moves a `revision`, so
  keep it from changing what a run or a list reads. `auth.ts` imports this module: it must not import `notes.ts` or `access.ts`
  (a cycle that stops most functions loading; `prepare:deploy` catches it, `tsc` does not).
- **Promote** (`promoteMemoryToProjectNote`): a memory `readableByKey` admits into a note, a suggestion below `edit`. No page
  calls it yet.
- **Moves**: a project that changed organization serves nothing until its owner turns the notes on again, which rewrites the state
  row and queues `restampProjectNotes` (pages of 10) for the rows' copies. Grants of the old organization are ignored.
- **Account merge** re-points every column that names the guest in a step of its own (`merge.ts`, `reassignProjectNoteRowsPage`, phase
  `notes` after `follows`), a page a call under 25 statements: the table loop of `reassignGlobalRows` reads every listed table on every
  call and has no room for more (`GLOBAL_CALL_QUERIES`), so these tables are in `GLOBAL_USER_TABLES_NOT_REASSIGNED`. Where the new
  account already holds a grant on a project, its grant wins and the guest's is dropped.
- The export (`export.ts`, apart from `gdpr.ts` so the project delete does not import `projects/functions`) holds only what the
  person wrote. `storeProjectNotesExport` reads it a page at a time and stores one object under the run's prefix: retired rows keep what a
  person wrote past any cap on active ones, so it can pass what a workflow step's result or the file step's dispatch body carries.

## IN A RUN

- **Where** (`load.ts#loadTeamNotes`): wherever `PROJECT CONTEXT:` goes, after it: chat and group runs (`loadRunContext`), edits
  (`streamAsync`) and task runs (`tasks/execute.ts`). A new path that adds project text adds this too. Triggers, sub-agents and
  messenger replies load no project, so none.
- **Who**: the run's user AND, when someone else started the turn (`startedBy`: a resumed group turn runs as the owner), that person
  must be above `hidden` with the switch on; the owner too gets nothing with it off. Labels are relative to the starter.
- **The block is untrusted text** (`frame.ts`): one escaped line an entry, so none can close it. It counts as untrusted context
  (no quick approval) and adds the `team-notes` context kind, which the saved-login allowlist lacks and `run-refusal.ts` refuses.
- **What fits** (`select.ts`): standing decisions, then decisions and then notes that share a salient term with a prompt of 3
  words or more; an entry too long for the room is skipped, never cut. Beside personal memory at most 3 entries and 1,500
  characters, and memory gives up that many of its 8 places; alone 6 and 3,000. A decision of the largest size does not fit
  1,500 characters. Decisions get no score weighting over notes: the tiers are strict, so one would change no order.
- **Cache** (`cache.ts`): the rows as one reader sees them, no author id, keyed by the state row's revision and the reader in the
  `.global()` `actionCache` under the project's name, 60 s; a project's erase drops its entries. A project without the switch
  costs 1 statement.
- **A paused run** saves its prompt and the project: the continuation sends the block only while the people may still read and
  every entry line reads the same in the rows now (`teamNotesStillCurrent`), else it goes without. Never by the revision, which a
  write racing another can leave unmoved (the cache tolerates that for its 60 s). A resume after a rate limit, a hold or a dead
  worker reads the notes anew, and stays untrusted if the run had any (`execute.ts`).

## ON A PAIRED COMPUTER

- A coding agent is told ONLY the notes its sender wrote (`host.ts`, `acp/lib/host-context*.ts`; `docs/agents/acp-context.md`),
  by their level, in a thread filed under the project's organization: an agent there may approve its own tools. A row goes only
  when it is wholly theirs (`notes.ts#isWhollyBy`): author and last writer, with `othersWrote: false`. It is `true` for a row that
  replaces another's, was FILLED IN from another's (`startedFromId`: every write sends it, `null` for a blank form, and an absent one counts as copied),
  or was written by an admin acting as them; unset (before the mark) counts as theirs not. A new writer of note text sets it.
  A send that carries one is signed `taintedBy: ["files"]`.
- Not covered: a cloud run's model can restate a note in words of its own, in a task it hands a paired computer's agent or in a
  chat that moves to one.

## STILL TO BUILD

The agent's proposals, and a button for promoting a memory (with the memory list that shows a project's own rows).
