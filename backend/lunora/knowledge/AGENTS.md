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
- **Keyword terms** — `hybrid.ts` splits with `lib/search-tokens.ts`, the mirror of Lunora's analyzer (it exports only
  a query's terms, each once) memory search uses too (Cyrillic `ё`/`й` kept, CJK runs as pairs). A CJK question is looked up as its first six pairs
  (`MAX_KEYWORD_TERMS`), so words later in a long CJK question reach only the vector leg.
