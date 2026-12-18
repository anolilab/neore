# Memory scope key: the read-back of the index

Why: a vector the scope walk patched is upserted to the index after the commit, and a failed upsert is logged and not retried
(`docs/agents/lunora-upstream.md`). A finished walk therefore does not say the index holds the keys, so retrieval filters on
`memory_scope` only with a done walk and a `verified:<ms>` marker (claim `memory-vector-scope-verified`).

How (`backend/lunora/memory/vector-scope-verify.ts`, state in `vector-scope.ts`):

- The walk's end arms an action. It pages through the user's memory vectors (`embeddings_1024.by_userId`), asks Vectorize `getByIds` for each vector id,
  and upserts again (`upsertNow`) each vector the index lacks or holds with another key. After a page's upserts it asks again which
  rows still exist and removes the others from the index, so a repair does not outlive a memory deleted meanwhile.
- Probe: `getByIds` also answers for a vector the index's metadata index does not cover (written before that index existed), and
  the filtered query never finds it. So a vector `getByIds` returns is also probed with the filtered query retrieval uses (its
  scope and its owning user); one the query does not return is upserted again. A full answer (100 hits) that lacks the vector proves nothing, so only a short answer counts as missing; the bucket keeps it short. **Cost: one query per vector** on every pass, a
  `getByIds` per batch of 5 on top. A run (40 calls) therefore reads back about 25 vectors, so a shard of 1000 vectors takes
  about 40 runs per pass, and a re-check repeats that weekly. A run starts a batch only with 14 calls of its budget left and saves
  its place inside the page (the page's cursor and the last vector handled, by creation time and id), so no vector is skipped or
  probed twice and a deleted row cannot shift the place.
- Probe bucket: every memory vector carries `memory_bucket` (one of 16 values, random at insert, stored on the row and written to
  the index as metadata, with its own metadata index declared in `alchemy.run.ts`). The probe adds it to its filter, so 120
  identical embeddings split to about 8 per query and a short answer proves a vector missing. A vector written before the field has
  none: the first pass gives it one (a patch on the row, which queues the index write itself; it is not upserted a second time),
  that pass is not clean, and the next pass reads it back and repairs a write that never landed, so the shard is verified only once every vector has the field. Order the deploy relies on: the
  metadata index is created in the deploy before the backend that writes the field is updated (Vectorize indexes a property only
  for vectors written after its index exists); no operator step beyond the deploy.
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
  `getByIds`, `upsertNow` and `deleteByIds` inside an action.
