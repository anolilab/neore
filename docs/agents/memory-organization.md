# Memories of an organization

A memory learned in a chat of an organization carries that organization (`memories.organizationId`) and is used only
inside it, whether or not the organization has a model list. A memory with none is the person's own and is usable in
every chat, an organization's included. The rules live in `backend/lunora/memory/organization-scope.ts`.

## What stamps a row

- The server, from the space the run resolved: the chat's own organization (`policyOrganizationOf`), else the one the run
  started in. Extraction takes it from `extractionSpace` (`jobPolicySpace`), the same space its model rules are read in, so
  the stamp and the policy agree. The `remember` tool goes through extraction. Compression stamps its summary with the
  organization of the chat whose rows it folds. Never take it from an `auth*` procedure's arguments.
- A paste or a file import, a manual edit and a promotion by reflection write the person's own. A manual edit keeps the
  row's stamp.
- A row saved before the column is placed by the `backfill-memory-organization` migration (the chat it was learned in,
  else the chat of its quote, filed in an organization or capped to one).

## What a read takes

- A read takes the person's own rows plus the run's organization's (`readableInOrganization`, `OrganizationReach`). The run's
  organization is `getMemoryRetrievalGate().memoryOrganizationId`: the run's space, only while the person is a member NOW
  (`memoryOrganizationOf`, the primary, failing CLOSED: a person who left, or a membership read that failed, reads the
  person's own rows alone). A chat that was named and cannot be read places no organization (`organizationUnknown`).
- Filtered where the row resolves: the window (`getActiveMemoriesForUser`: it keeps reading past other organizations' rows to
  fill the window, but they count against the shared read budget, `ACTIVE_READ_MAX_ROWS` rows, so a personal run's window is
  short when more than that many newer rows are another organization's; the vector and keyword legs still find by relevance), the vector hits (`getMemoriesByEmbeddingIds`), the keyword lookups (`searchMemoriesByKeyword`, before a
  term's count) and, as a second guard, in ranking (`inScope` behind `topScopedHits`, `withSearchHits`, `keywordLookupOf`).
  The vector index is not filtered by organization (its `memory_scope` key is not changed): other organizations' vectors
  can use slots of the 90 asked of the index.
- Callers: the injected block (`loadRunContext`: a chat run and a group turn pass the thread's organization first;
  `runHeadlessAgent` passes the space it judged its models in), `search_memory` and `forget` (they name the chat), and an API
  key (names no organization, so it reads the person's own alone: `readableByKey`, which the project-notes copy uses too).

## What a write takes

- A match, confirmation, revision, supersession, merge or compression takes only the rows of the fact's own organization
  (`sameOrganization`, `organizationOnly`): extraction's existing rows and its prompt, vector dedup, `reviseExtractedMemory`,
  `confirmMemories`, `saveMemoryBatch` (supersede target, `evidenceFrom`, `compressedFrom`, the requested known-text check), the
  import's whole save (always the person's own), and the compression read.
- Nightly reflection never sends an organization's row to its model, merges, revises or promotes it (a row naming its
  organization, or an unstamped one whose chat is filed in one, is `held`); it still expires and decays within the same
  selection cap. `applyReflectionOps` refuses a merge across organizations and a promotion of an organization's row. Rows of an
  organization are therefore never consolidated by reflection.
- A re-embed is judged in the row's own organization (`reembedSpace`), by the owner's membership.
- **Nothing is learned for an organization the person does not belong to, or whose space cannot be told.** Extraction (and so
  `remember`, which goes through it) checks the person's membership of the chat's organization before it reads the turn
  (`getMemoryOrganization`, the primary, failing closed: a read that fails is no membership), so a person who left, a deleted
  organization or a collaborator who is no member files nothing; the turn stays extractable. A run that could not confirm its
  session's organization (`setRunSessionOrganizationUnknown`) hands that to the job (`afterRun`, the `remember` tool), and a chat
  filed in no organization is then unplaced (`jobPolicySpace`): nothing is learned, and `remember` answers `unavailable` without
  taking the prompt's claim. `/chat/start` refuses a sign-in it cannot place, and a grant sign-in is placed as personal there (as
  for models), so no chat run sets the mark today; every caller that does carry it is held to it.
- The memory block's 60 s retrieval cache (`retrieveMemories` in `chat/lib/agent-run.ts`) is read and filled by a run in an
  organization only once the person is confirmed a member now (`getMemoryOrganization`, failing closed): a removed member, or
  one whose membership read failed, is answered by the search itself and never from what an entry holds from when they
  belonged. The search is always given the run's own organization, whatever that check said: its gate judges that space's
  policy (an organization that lists no embedding model reads by keyword) and the membership itself, so a failed read cannot
  make it believe the run is personal and open embeddings the policy forbids.

## The settings list, export and erasure

The settings list shows every memory of the person and carries `organizationId` (the web does not label it yet). The export
and the erasure are unchanged in scope.

## Rollout and gaps

- Deploy runs `backfill-memory-organization` after the deploy (`deploy.yml`, every migration in `migrations.ts`). Until it has
  run, an older organization memory reads as the person's own (as before). **A row it cannot place stays the person's own:** a
  chat that is on another owner's shard (a collaborator's row learned in the owner's chat: this shard cannot read it), a purged
  chat, no chat at all, a chat in no organization, and a chat started in an organization and never filed in it (nothing stored
  that). Failing closed would hide every memory whose chat was deleted, which are ordinary personal memories. An id in a row
  that is no id is skipped, so one malformed row cannot fail a shard's run.
- A memory of an organization the person left, or of a deleted organization (its threads keep `organizationId`, memories are not
  swept), stays stored and listed in settings and is used nowhere.
- Reflection never consolidates an organization's rows (no merge, revision or promotion), so they can pile up as near-duplicates.
  The same fact can be stored twice, once in each space.
- The stamp follows the run's space: a personal, unfiled chat continued under an organization session stamps its facts with that
  organization (`memory/extract.organization-scope.test.ts`). The backfill and reflection place an older row by the chat's own
  organization only.
- A collaborator's older rows learned in an owner's organization chat cannot be placed (the chat is on another shard): they stay
  the collaborator's own.
- The vector index is not filtered by organization (`memory_scope` is unchanged). The settings list carries `organizationId` but the
  web shows no label yet. A run in an organization reads the person's membership once more (a personal run reads none).
