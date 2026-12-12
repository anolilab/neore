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
  `t:<threadId>@<at>` (a confirmation with neither is `c:<now>`, so it is never lost), and `import:<app>` for an
  import. The same message or the same named app twice is one source, so a retried extraction or a repeated import
  never makes a row confirmed. A file or paste of no named app (`other`, which every file import is) may come from any
  assistant, so each import is its own source (`import:other@<importId>`, one id for every batch of one file, and one per paste):
  a second file can confirm a line, and one file split into batches never confirms itself.
- Keys are added only where a write already confirms a row, after its own checks: `confirmMemories`, the `known`
  path of `saveMemoryBatch`, `reviseExtractedMemory`, and the import save's merge, twin, confirmation and known-text
  paths. A compression summary (one that names no source at all: the rows the compression read; one whose named
  sources all changed since: none) and a reflection promotion
  start with the union of their sources' keys; a reflection
  merge, IGNORE (`duplicate`) and UPDATE (`revised`) hand the retired row's keys to the survivor. A contradiction
  (`contradicted`) and a retirement by itself hand nothing on.
- The person's own acts add no source: a bring-back or a type or date edit sets `lastConfirmedAt` only. A rewrite of
  the text replaces the keys with one for the person's own wording (`u:<now>`): what backed the old text no longer does.
- The keys never leave the server: the list returns `status` only. The GDPR export carries the column with the row.

## Rows saved before the column

A row without `sourceKeys` (other than a summary or a promotion, which folds several rows and so has no status
without them) reads as `mentionedOnce` while nothing confirmed it after its save (`lastConfirmedAt` within
5 seconds of `_creationTime`, one write), and as unknown (no status) otherwise, since earlier confirmations were not counted. The
first write that adds a key starts from the row's own origin (its quote's message, its import's app, else the row),
plus one key for the uncounted confirmations when it had any, so such a row never turns into mentioned once.

## Retrieval

Retrieval does not read the status: the eval fixture (`__fixtures__/retrieval-eval.json`) has no source or evidence
field, so a status weight would score every row alike and the eval could not show a change.

## Auto-retirement

A row that stays *mentioned once* for 60 days is retired by the nightly reflection as `unconfirmed`, and stays under
Retired memories, where it can be brought back. Rules: [memory-retired.md](memory-retired.md).
