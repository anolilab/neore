# Memory evidence status

How well a memory is backed, shown in Memory settings (`backend/lunora/memory/evidence-status.ts`).

## The three statuses

- **Stated**: the person said it themselves. The row was asked for (`source: "requested"`), written in settings
  (`manual`), or carries a verbatim quote of their typed words (`evidence`, which only passes `factEvidence` /
  `evidenceQuote`). Since the evidence gate, every fact extraction saves has a quote, so a new extracted row is stated.
- **Confirmed**: two or more distinct sources (`sourceKeys`).
- **Mentioned once**: one source, never backed again. In practice an imported line, or an older row saved without a
  quote.

A row can be both stated and confirmed; the list shows `stated`.

## Sources

- `sourceKeys` holds distinct keys, at most `MAX_SOURCE_KEYS` (6): `m:<messageId>` for a quote with a message, else
  `t:<threadId>@<at>`, and `import:<app>` for an import. The same message or the same app twice is one source, so a
  retried extraction or a repeated import never makes a row confirmed.
- Keys are added only where a write already confirms a row, after its own checks: `confirmMemories`, the `known`
  path of `saveMemoryBatch`, `reviseExtractedMemory`, and the import save's merge, twin, confirmation and known-text
  paths. A compression summary and a reflection promotion start with the union of their sources' keys; a reflection
  merge, IGNORE (`duplicate`) and UPDATE (`revised`) hand the retired row's keys to the survivor. A contradiction
  (`contradicted`) and a retirement by itself hand nothing on.
- The person's own acts (an edit, a bring-back) add no key: they set `lastConfirmedAt`, nothing else.
- The keys never leave the server: the list returns `status` only. The GDPR export carries the column with the row.

## Rows saved before the column

A row without `sourceKeys` reads as `mentionedOnce` while nothing confirmed it after its save (`lastConfirmedAt` within
a minute of `_creationTime`), and as unknown (no status) otherwise, since earlier confirmations were not counted. The
first write that adds a key starts from the row's own origin (its quote's message, its import's app, else the row).

## Retrieval

Retrieval does not read the status: the eval fixture (`__fixtures__/retrieval-eval.json`) has no source or evidence
field, so a status weight would score every row alike and the eval could not show a change.
