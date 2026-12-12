# Memory scope key: the read-back of the index

Why: a vector the scope walk patched is upserted to the index after the commit, and a failed upsert is logged and not retried
(`docs/agents/lunora-upstream.md`). A finished walk therefore does not say the index holds the keys, so retrieval filters on
`memory_scope` only with a done walk and a `verified:<ms>` marker (claim `memory-vector-scope-verified`).

How (`backend/lunora/memory/vector-scope-verify.ts`, state in `vector-scope.ts`):

- The walk's end arms an action. It pages through the user's memories by cursor, asks Vectorize `getByIds` for each vector id,
  and upserts again (`upsertNow`) each vector the index lacks or holds with another key. After a page's upserts it asks again which
  rows still exist and removes the others from the index, so a repair does not outlive a memory deleted meanwhile.
- A run makes at most 40 calls (a worker's subrequest limit), saves its cursor and whether the pass found anything in the claim,
  and schedules the next run. A pass that repaired anything is followed, five minutes later, by a new pass (up to 12); only a whole
  pass with nothing to repair records the marker. A run that died is taken over by the housekeeping sweep once its 15-minute lease
  lapses. A restarted walk deletes the marker and the re-check claim.
- A verified shard is read back again once a week (claim `memory-vector-scope-rechecked`, armed by the same sweep, one shard per
  sweep), for vectors linked since; the marker, and so the filter, stays on meanwhile.
- Unconfirmed against a real index: that `getByIds` returns `metadata.memory_scope`, the 20-id chunk, and the shard namespace of
  `getByIds`, `upsertNow` and `deleteByIds` inside an action.
