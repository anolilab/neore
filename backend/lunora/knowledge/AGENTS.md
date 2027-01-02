# KNOWLEDGE — AGENT NOTES

## INVARIANTS

- **Knowledge rerank** — `POST /internal/rerank` on the gateway wraps Workers AI
  `bge-reranker-base`; `retrieve.ts` blends its order with the RRF order instead of
  replacing it (the model is English/Chinese). `AI` is unbound in dev, so the route
  answers 503 by design and retrieval keeps the fused order. `workers-types` lost
  `query` from the model's input type — the request still needs it. The rerank and the query embedding each run only when the
  requester's rules and the run's organization allow them (`chat/lib/embedding-policy.ts`; `search` takes the run's `organizationId`, or
  `organizationUnknown`): otherwise retrieval is keyword-only and the fused order stands. A file in a collection shared with an organization is
  ingested and summarised in that organization's space (`file-space.ts`): its lists hold for the summary, the vectors need the embedding
  access, and an unreadable collection or policy fails the file for a retry. Any other file reads no organization; a chunk saved without a
  vector is read by keyword search as any other, and none is embedded again once a list is lifted.
- **Uploaded objects** (`uploads.ts`) — a `purpose=knowledge` upload is already at its row's `storageKey`, so `finalizeKnowledgeUpload` copies
  nothing and may be repeated. Never delete such a key without looking for its row. Every upload has a row in `knowledgeUploadReservations`
  from its TUS create: its declared bytes count against the quota for every add, the finalize inserts the file row only while it is there
  and consumes it, and every discard deletes it in the mutation that schedules the object's delete. The reap runs an hour after the create,
  again each hour the upload state was written in the last one, and discards after a day at the latest; housekeeping discards reservations
  over 25 h old. A TUS `DELETE` drops a still-reserved upload at once (`terminateKnowledgeUpload`, from the route), only where the handler
  terminated it or refused it as finished: never under a chunk still being written, whose parts stay in the bucket. The web sends it for an
  upload cancelled or failed before its finalize, again if refused. Its large uploads outlive the Settings page
  (`apps/web/src/features/knowledge/stores/`): a new way a session ends calls `cancelLargeKnowledgeUploads`. A guest gets no such upload (route and finalize): a merge moves the row but not the key, and the reap looks on the
  guest's shard only.
- **Vector deletes** (`delete-embeddings.ts`) — a failed batch is scheduled again as one job (1 min, 10 min, 1 h), then logged; an error
  code a retry cannot change is logged at once. Erasure (`gdpr.ts`) deletes in its own mutation, not through this.
- **Job files** (`extraction-jobs.ts`, `job-state.ts`) — an upload over 5 MB whose create found `knowledgeParserJobs`, the `documentJobs`
  binding and `DOCUMENT_JOBS_SECRET` (up to 2 GiB) is born with `ingestJobId` and is never written by the parser: the parser writers refuse
  it, and a row with no job is written as before (keep it so: `job-less-rows.test.ts`). Who may write in which state is the table above
  `updateFileStatus`. Read state through `knowledgeJobState` (status first). Each step writes vectors, passages, cursor and the next job
  in ONE mutation after a lease on the cursor. A message of the row's own job while `indexing` is dropped, never an orphan's: an orphan's
  `done` deletes the slices. Cap 20,000 passages (parser path 5,000). Remove such a file with `removeKnowledgeFile` (mark and drain),
  never `deleteKnowledgeFile`; a delete path also calls `scheduleKnowledgeJobStop`. `ingestFileRef` is stored, never rebuilt.
  A writer that only sets `failed` (the reaper) leaves output behind: the job's check deletes it. Rules or a policy that cannot be read fail
  the file at once, as an ingest does. Every query that hands rows to a client passes them through `withoutJobFields`. `listFiles`
  declares its `.output()` from `schema.ts#listedKnowledgeFileFields`: a new column goes there or is kept back in `job-fields.test.ts`.
- **Stop and Try again** (`extraction-jobs.ts`) — the owner stops a `reading`/`indexing` file and tries a `failed` one again. A try is a new job
  id, so every step, message and check of the old one drops. One job, one check chain. Purging one job's output is `purge: "job"`, never
  `file`: a late retry of `file` deletes the next job's slices.
- **Files added by others** — every writer (`addFile`, `addUrl`, `addDocuments`, `finalizeKnowledgeUpload`) sets `knowledgeFiles.addedByOthersAt`
  from a sign-in not the owner's own (`callerSessionNotOwn`, `signInMarks`; an API key names none, so it counts); never cleared, and
  `searchKnowledgeBase` marks the run's chat on a hit from one, as on a hit from a shared collection.
- **Keyword terms** — `hybrid.ts` splits with `lib/search-tokens.ts`, the mirror of Lunora's analyzer (it exports only
  a query's terms, each once) memory search uses too (Cyrillic `ё`/`й` kept, CJK runs as pairs). A CJK question is looked up as its first six pairs
  (`MAX_KEYWORD_TERMS`), so words later in a long CJK question reach only the vector leg.
- **Parsers of outside content** — a page, a feed, a pasted or uploaded document, a webhook body is a stranger's, so a reader of it does linear work: one forward pass, no pattern that rescans to the end from each opener (`<x[^>]*>`, `<x>[\s\S]*?</x>`). `lib/hostile-input.test.ts` is the table: each reader has a row with its worst input (100,000 anchors, nesting, tags that never end, a 1 MB line, 50,000 entries) and a bound on a count (`ReadStats.read`) or on the size of the result, never a time. A file that reads markup with an open-ended pattern and has no row fails the guard at the bottom of that file; add the row, or a reason to `NOT_HOSTILE`.
