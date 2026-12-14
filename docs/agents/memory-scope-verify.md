# Memory scope key: the read-back of the index

Why: a vector the scope walk patched is upserted to the index after the commit, and a failed upsert is logged and not retried
(`docs/agents/lunora-upstream.md`). A finished walk therefore does not say the index holds the keys, so retrieval filters on
`memory_scope` only with a done walk and a `verified:<ms>` marker (claim `memory-vector-scope-verified`).

How (`backend/lunora/memory/vector-scope-verify.ts`, state in `vector-scope.ts`):

- The walk's end arms an action. It pages through the user's vector rows by cursor, asks Vectorize `getByIds` for each vector id,
  and for each one the index lacks or holds with another key calls an internal mutation on the user's shard
  (`requeueMemoryVectorsStep`). The mutation re-reads the row and its memory in its own transaction and queues the index write
  after that commit (`ctx.vectors.upsert`), the way a memory's own delete queues its index delete. A vector whose memory is gone
  or unlinked, or of an account being erased, is not written. The mutation costs the run one call plus one per queued write.
- What the tests prove: the repair writes nothing for a row that is already gone when the mutation runs, nothing for an unlinked
  vector or an account being erased, and a queued write that the index drops is found by the next read-back pass, which does not
  record the shard verified until the vector is in the index. What is assumed, not proven: that queued writes of one shard reach
  the index in commit order. A memory deleted after the repair read its live row, but before its queued write is applied, depends
  on that order; if a leftover vector shows up, do not rule the repair path out. A queued write that fails is not reported.
- Deleting a memory's vector goes through `deleteVectorRow` (`ctx.db.delete` on `embeddings_1024`), a vectorized table, whose row
  delete Lunora's sync queues as an index delete after that commit; the repair adds no delete of its own. That hook is not
  exercised by the test harness (its `ctx.vectors` is a stub), so it is relied on, not tested here.
- The scan pages the user's vector rows (`embeddings_1024.by_userId`, ordered by the row's creation), not the memories: an edit
  of a memory's type, bot or project moves it in every memory index, and would move it behind the cursor.
- Each scheduled run carries a token stored in the claim; only the run holding the current token advances the pass or records the
  marker, so a late or redelivered job of an earlier run exits without writing.
- The first verification of a shard starts with one backfill pass that upserts again every vector created before the walk began
  (the walk skipped them as already keyed, but Vectorize does not index a metadata field retroactively), then a read-back pass. A
  weekly re-check does not backfill. Vectors created after the walk began are not forced.
- A run makes at most 40 calls (a worker's subrequest limit), saves its cursor and whether the pass found anything in the claim,
  and schedules the next run. A pass that repaired anything is followed, five minutes later, by a new pass (up to 12); only a whole
  pass with nothing to repair records the marker. A run that died is taken over by the housekeeping sweep once its 15-minute lease
  lapses. A restarted walk deletes the marker and the re-check claim.
- A verified shard is read back again once a week (claim `memory-vector-scope-rechecked`, armed by the same sweep, one shard per
  sweep), for vectors linked since; the marker, and so the filter, stays on meanwhile.
- Unconfirmed against a real index: that `getByIds` returns `metadata.memory_scope`, the 20-id chunk, and the shard namespace of
  `getByIds` inside an action and `upsert` inside a mutation; and that queued writes of one shard run in commit order.
