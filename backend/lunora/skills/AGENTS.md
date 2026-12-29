# SKILLS — AGENT NOTES

## INVARIANTS

- **Who writes an organization skill** (`access.ts`): the owner and the organization's admins; at `orgAccess: "edit"` any member of it.
  The owner alone sets the level (`setSkillOrgAccess`); `none` clears it, never `null` or a removal. A level applies only while the
  skill is shared with its organization. The `skills` RLS `update` predicate (`lib/rls/policies.ts`) spells the same rule: change both.
  At `edit` the tool set, `searchMode` included, stays the owner's (`changesSkillTools`): nobody reviews such a write. Unsharing
  writes `none`, and a level is set only while the row still reads shared. The editor takes `edit` back before it saves content.
- At `orgAccess: "suggest"` a member who cannot write the skill offers a change (`proposals.ts`; the queue's rules are
  `content-proposals/AGENTS.md`). A suggestion carries instructions, variables and config, never tools. A skill that leaves the
  organization or is deleted queues the void of what is pending. The inbox (`listSkillProposals` with no skill) holds
  what waits on the caller's own skills and, for an admin of the active organization, on its shared ones.
- Every `updateSkill` write is one `patchIf` on the `currentVersion` and `updatedAt` read (on the primary), metadata-only saves
  included; `baseUpdatedAt` refuses a form opened on an older row, so the editor opens on `getSkill`, not the listed row. The
  revision is inserted first: a refusal rolls back the shard, never D1. A lost race is CONFLICT.
- Shares, unshares, level changes and writes by someone else are recorded in the sharing history (`sharing-history/AGENTS.md`) by
  `recordSharingEventAfterWrite`, which never fails the write: a skill write spans D1 and shard rows, and only the shard's roll back.
- **Learned procedures** (`learnedSkills`, `learned.ts`): the user's own procedures, written by the assistant. They are
  never shared or put in `skills`. Each has one scope: the user's own, one bot's or one project's (`botId` / `projectId`,
  never both). Every write goes through `saveLearnedSkill`:
    - scrubbing comes first (`scrubLearnedDraft`: memory's secret redaction on all three fields, and a field naming a
      health condition drops the draft);
    - a draft alike an active procedure of its scope (word overlap ≥ `SAME_PROCEDURE_LIKENESS`) updates it, unless that one
      is locked, and then nothing is written;
    - the caps are `LEARNED_LIMITS`: 20 active per scope and 200 per user. Past one, the least recently used unlocked
      procedure is archived (`evicted`); when every one is locked nothing is saved (`full`). The archive keeps 100,
      oldest unlocked deleted first. Text loses invisible characters before redaction, and identity and account numbers (an SSN, an IBAN, a
      Luhn-valid card number) are redacted too; a near copy updates the most alike. The write re-reads both opt-ins (`off`).
- **Owner procedures** (`learned-functions.ts`): list, edit, archive, bring back, delete, each NOT_FOUND on another user's row.
  An edit is scrubbed and locks the row (a sign-in `callerSessionNotOwn` rejects, an admin's or an extension's, sets `editedByImpersonator` instead). Only an active row is edited,
  and such a sign-in may not edit or delete a locked one. A run listing a marked row records `learned-procedures-by-others`, and `procedure_read` marks the chat before it hands one on. The owner's archive spares its row from the prune and is refused once
  the archive holds its cap of locked rows; a row the cap evicts may be pruned at once. A bring-back past a cap is refused (CONFLICT) and evicts nothing.
- **Capture** (`learned-capture.ts`, logic in `learned-capture-logic.ts`): scheduled by `afterRun` only for the owner's
  own reply on their shard that ended (`execute.ts` passes `learnedSkills` off for a reply paused on an approval, whose
  continuation carries no prompt, and for a run the repeated-call guard ended; group turns, headless runs and replies recovered after
  their worker died, `recover-finished-reply.ts`, pass none; nor does a resumed invocation (a rate limit or an interrupted run), which holds only its own steers), with memory extracted and
  the opt-in on; `learnedCaptureArgsOf` builds its input, reading secrets and health
  words over everything typed before the cut. One job per prompt,
  claimed on thread + prompt message, in the claim: no privacy marker (`private`), no secret or health condition (`mentionsHealth`) in the typed text, a long (`MIN_TOOL_STEPS`) or
  steered run with typed text, both opt-ins, `requestedChatRefusal`, no account erasure, then the day's `skills/learnedDraft` budget. The drafter reads
  only typed text and step kinds (a built-in by name, others as `mcp`, `device`, `other`; a preliminary result is no step,
  and a JSON result `{ ok: false }` is a failed one), never arguments, results or the reply; the job maps each kind again
  (`toolKind`, which keeps a kind), re-checks the opt-ins, the chat and the erasure right before the call (`isCaptureAllowed`)
  and calls once (`maxRetries: 0`). The save re-checks the chat, and
  also refuses during erasure (`deleting`) and tells a health drop apart (`health`).
- **Showing procedures to a run** (`learned-run.ts`, `chat/tools/procedure-read.ts`, `buildLearnedProceduresContext`): `listRunProcedures` lists at most 10 active rows across the run's scope pairs (each pair whole, never one naming both ids),
  without steps; `readRunProcedure` returns one's steps only for the user's own active row of one of those scopes, and only in a
  chat that is the owner's alone by memory's rule (`pastChatsRefusal`: a locked chat reads, a shared, public or background-run
  chat does not), the same `not_found` for a missing, foreign, archived or out-of-scope row. The use bump never fails the read.
  The block and the steps are notes, not instructions; `withoutMemoryContext` strips the block with the memory block.
  Only the interactive chat run lists them (`loadRunContext({ procedures: true })`, from `execute.ts`): the scopes are
  `scopesOf` over the bot, the thread's project and the user's own, listed only with both opt-ins on and the chat check passing
  (asked for this purpose, memoised with memory's). A group turn, a headless or trigger run, a sub-agent's run and a recovered
  reply list none. The block is in the prompt only while the run's tools hold `procedure_read` (a candidate like `instruction_read`,
  kept by a bot's `allow` list, removed by an `exclude`); a listed procedure taints the run (`untrustedContext`, the `learned-procedures`
  system-context kind) even when the tool is later removed. A pause records `procedureScopes`; its continuation lists anew there. An opt-in turned off mid-run or during a pause stops
  `procedure_read` (`off`) but leaves the listed titles in that run's prompt, as memory's block stays.
- **The `createAgent` tool** (`agent-creation.ts`): a skill's text reaches later system prompts, so it keeps
  `needsApproval: true` hard-coded, takes no "always allow", is approved in the chat only, and is offered only to a real
  account in an interactive run in a chat that is its own alone. The card shows all that is stored, so input that would be
  cleaned on save is refused (`agent-creation-input.ts`); a new input field goes on the card too. It writes through
  `insertSkill`, never a direct insert, switched off:
  it reaches no prompt (so it does not trip the check below) and its `/<slug>` says to turn it on.
  It is judged like a follow-up: `chat/lib/run-refusal.ts` (text in the system prompt, ANY enabled skill included, so it
  works only in a chat with no skills on) and `chat/history-refusal.ts` (web, MCP, device and knowledge results, text the
  person did not type, other authors, summaries). It refuses a slug `findSkillBySlug` resolves in any of the person's
  organizations, brings no `BUILTIN_TOOLS_PRIVATE_CHAT_ONLY` tool as an extra tool, and is itself private-chat-only.
  Its call is cut for every reader but the thread's owner (`withholdOwnerOnlyParts`, through `viewRowsFor`): a new read of
  stored rows goes through it.
- Opt-in: `userSettings.learnedSkillsEnabled`, absent = off, and memory must be on too. Turning it off stops capture
  and keeps the rows. They are erased with the account (`gdpr.ts`) and exported (`collectLearnedSkillsForExport`).
- **A bot's skill set** (`bots/skill-selection.ts`) is applied by `resolveSkillsForRun`; the rules are in
  `chat/AGENTS.md`.
- **Others' text in a skill** is one predicate, `access.ts#skillHoldsOthersText`: a run reads it (`executor.ts`) and a fork keeps `othersWroteAt` by it, since the fork's source is `official`.
- **A person's choice of skills for a project** (`projects/skill-choice.ts`, `userSettings.projectSkillChoices`; absent = all, a list of
  ids = only those, empty = none) is built as their choice of servers is (`chat/AGENTS.md`): each member's own, set by them alone, erased
  with the project, only narrowing. It is a CONVENIENCE: no access check may rely on it, so a chat or project that cannot be found leaves
  every skill, where the servers' choice leaves none. `resolveSkillsForRun` applies it with the bot's set (`withinProjectChoice`: an
  `include` skill must be chosen too) by the project of `botThreadId`'s lead chat and, for a task's sub-agent, the task's (`taskId`), so
  every caller that resolves skills has it; a left-out `/<slug>` is refused with a reason, as a bot's is, and never runs as plain text.
  `acp/lib/host-context-send.ts` applies it to what a coding agent is told, and it is part of the stamp. Outside it, as outside a bot's
  set: a task's assigned skill and group participants, which the owner named by id. A paused reply resumes with the skills it had.
  A project's copy takes the copier's list along (`copyProjectSkillChoice`).
- **The skills list** (`getSkills` → `calculateSkills`, helpers in `listing.ts`): each source is read page by page up to
  `MAX_LISTED_SKILLS` (1000), not cut at one page. A skill is on only with a `userSkills` row switched on, own skill or not,
  because the chat run reads the same rows. `getSkills` caches per viewer for 30 s; `fresh: true` skips the cache, for a read
  that follows a change (the phone's). A shared skill's edit does not invalidate other viewers' caches.
