# Memory scope key: the read-back of the index

Why: a vector the scope walk patched is upserted to the index after the commit, and a failed upsert is retried for hours and then
given up on (`docs/agents/lunora-upstream.md`). A finished walk therefore does not say the index holds the keys, so retrieval filters on
`memory_scope` only with a done walk and a `verified:<ms>` marker (claim `memory-vector-scope-verified`).

How (`backend/lunora/memory/vector-scope-verify.ts`, state in `vector-scope.ts`):

- The walk's end arms an action. It pages through the user's memory vectors (`embeddings_1024.by_userId`), asks Vectorize `getByIds` for each vector id,
  and for the ones of a batch the index lacks or holds with another key calls one internal mutation on the user's shard
  (`requeueMemoryVectorsStep`). The mutation re-reads the row and its memory in its own transaction and queues the index write
  after that commit (`ctx.vectors.upsert`), the way a memory's own delete queues its index delete. A vector whose memory is gone
  or unlinked, or of an account being erased, is not written. The mutation costs the run one call per batch plus one per queued write. A row it has to patch (a missing bucket, a merged guest's owner key) is written by the sync of its own patch, which queues the index write after the commit, so no second, explicit write follows; the patch carries `vectorText` when the row lacks it, since a sync of a row without one would delete the vector from the index. The mutation takes the run's claim, token and mode and writes nothing for a job that no longer holds them (a late job, or a walk a guest merge restarted).
- What the tests prove: the repair writes nothing for a row that is already gone when the mutation runs, nothing for an unlinked
  vector or an account being erased, and a queued write that the index drops is found by the next read-back pass, which does not
  record the shard verified until the vector is in the index. What is assumed, not proven: that queued writes of one shard reach
  the index in commit order. A memory deleted after the repair read its live row, but before its queued write is applied, depends
  on that order; if a leftover vector shows up, do not rule the repair path out. A queued write that fails is not reported.
- Deleting a memory's vector goes through `deleteVectorRow` (`ctx.db.delete` on `embeddings_1024`), a vectorized table, whose row
  delete Lunora's sync queues as an index delete after that commit; the repair adds no delete of its own. Proven: a repair writes
  nothing for a row already gone when its mutation runs. Not proven: the sync hook itself (the harness's `ctx.vectors` is a stub).
  **Open:** a namespaced index delete skips an id it cannot read yet, so a memory deleted after a repair write was accepted but
  before the vector is readable can leave the vector in the index, and the binding cannot list index ids to find it later. No
  sweep or ledger is built here; the limit is filed upstream as
  [lunora#1882](https://github.com/anolilab/lunora/issues/1882), fixed in `@lunora/bindings@alpha.155`; this has not
  been re-checked against the fix.
- Probe: `getByIds` also answers for a vector the index's metadata index does not cover (written before that index existed), and
  the filtered query never finds it. So a vector `getByIds` returns is also probed with the filtered query retrieval uses (its
  scope and its owning user); one the query does not return is queued for the index again. A full answer (100 hits) that lacks the vector proves nothing, since identical embeddings tie and a rewrite leaves the tie, so only a short answer counts as missing. **Cost: one query per vector** on every pass, a
  `getByIds` per batch of 5 on top. A run (40 calls) therefore reads back about 25 vectors, so a shard of 1000 vectors takes
  about 40 runs per pass, and a re-check repeats that weekly. A run starts a batch only with 12 calls of its budget left and saves
  its place inside the page (the page's cursor and the last vector handled, by creation time and id), so no vector is skipped or
  probed twice and a deleted row cannot shift the place.
- Probe bucket: every memory vector carries `memory_bucket` (one of 16 values, random at insert, stored on the row and written to
  the index as metadata, with its own metadata index declared in `alchemy.run.ts`). The probe adds it to its filter, so 120
  identical embeddings split to about 8 per query and a short answer proves a vector missing. A vector written before the field has
  none: the scan forces it, and the repair mutation gives it a bucket in the same transaction as its queued write, so no vector is
  written outside the commit order. A write the index drops is found by the next pass, as for any other repair.
  **Readiness gate:** the deploy declares the bucket's metadata index before the backend, but Cloudflare builds it asynchronously
  and the deploy cannot wait for it, so declaration order proves nothing. Before a run probes or writes a bucket, it writes a canary
  vector (a memory vector of the owner's in a scope no chat reads, with a known bucket), asks the index for it by the bucket filter
  (4 tries, 2 s apart) and removes it. Found means the index serves the filter for a write made after it; the shard records that
  (`memory-vector-bucket-ready`) and does not check again. Not found puts the run off for 30 minutes and gives back the attempt its
  arming counted, so an index still being built cannot use up a shard's attempts; the sweep arms the run again from the same place.
  The check costs up to 7 calls of the first run's budget. A vector written before the index exists is not covered by it: the probe
  finds it missing and the pass rewrites it.
- A repair also corrects a guest-merged memory's stored `model_table_userId` (the merge re-points only a column equal to the raw
  guest id, so the composite `model|table|<owner>` key can still name the guest): the scan flags such a row, and the repair
  mutation patches it to the receiving account's key in the same transaction, so the row and the index agree. The account merge
  (`lib/account-merge.ts`) treats that key as a derived field of `embeddings_1024`: it is left out of the row digests its import
  markers hold, so a corrected key is no edit and the guest's later delete still takes the copy back; an inserted copy is still
  written whole, and a marker recorded before the change is accepted by its old digest too.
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
