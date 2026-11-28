# Retired memories

How a memory stops being current, and how the person brings it back (`backend/lunora/memory/retired.ts`).

## Retiring

- Every retirement goes through `supersedeMemory`, which takes a required reason. It writes `retiredReason` and
  `supersededBy`, and `retiredAt` unless the list would hide the row (below), so a retired row can lack a timestamp.
  It clears the row's `embeddingId` link and deletes the vector's row in the same transaction, before it commits; the
  vector index follows that delete after the commit. If the delete fails, the same transaction records it in
  `memoryCleanups` for a retry, so a retired row's vector may still be pending removal.
- Reasons: `revised` (extraction's belief revision, the import's supersede, a requested save that matched a known
  row), `merged` (a reflection merge, and a promotion of repeated activities), `compressed`, `expired`, `decayed`,
  `contradicted` (a reflection revision that replaced one row by the other), `duplicate` (a belief revision's IGNORE:
  the newer row only restated the older, which stands), `brought_back_over` (the newer version
  retired when the person brought an earlier one back). Reflection reads the reason from the op's
  shape (`reflectionRetiredReason`). There is no `manual` reason: settings has no retire action, only delete.
- Rows retired before these columns get `retiredAt` from the `backfill-memory-retired-at` migration (their last write,
  else their creation time) and no reason; the list shows "reason not recorded".
- A compression's sources point at the summary that names them (`evidenceFrom`, else the first one saved), so deleting
  or forgetting that summary erases them as its older versions (`eraseOlderVersions`, through `deleteMemoryRows`), with
  their vectors and digest entries. A row retired by itself with no reason (retired before reasons were kept: it may
  be a compression source whose summary is already gone, which nothing ties to it) or as `compressed` (a compression
  that saved nothing) is never listed and never brought back (`hiddenRetiredRow`, `retired-row.ts`). Such a row gets no
  `retiredAt` (`supersedeMemory`, and the backfill skips it), so it never enters the list's index; as a backstop the
  list reads on (at most four reads a page, each asking only for the rows still missing, so a page never passes the size
  asked and the cursor stays exact) until a page has rows to show or the list ends.
- Clear all (`clearAllUserMemories`, an action) removes every memory row that existed when it began, retired ones
  included, and the digests written by then: one `clearMemoriesBatch` write of 500 after the other, walking the rows
  once by a cursor. The walk is by type, so an edit that changes a row's type can move it behind the cursor: a pass
  that reached the end starts again from the first row, and the clear is done only once a whole pass deletes nothing. `startedAt` is the first write's time; a memory learned
  meanwhile stays. It stops early at 40 writes (the Free plan's 50 subrequests), at 20 seconds or when a write fails,
  and returns how many are left (`left`, counted within one 2,000-row read): nothing is hidden, so what it did not reach
  stays listed and in use, and the settings show the failure with "Try again", which goes on from there. A vector delete
  that fails is recorded for a retry in its write, as for any delete. It is offered while any history is kept
  (`getMemoryStats.retired`), so a secret-only retired row can always be removed. That count comes from one read that
  stops at 2,000 rows (`capped`); past it the dialog says "2000+", never fewer than it deletes.
- No sweep deletes retired rows. A delete of a memory still removes the older rows that point at it
  (`deleteMemoryRows`): 100 in its own write, the rest through a follow-up job (`eraseOlderVersions`), so for a long
  history some older versions remain until that job finishes. Until then a row whose chain ends at a memory that no
  longer exists, however long the chain (`currentSuccessor` marks it `deleted`), is not listed, and bringing it back
  is refused: a bring-back would cut the link the job finds it and the versions older than it by. So is a row whose
  walk cannot reach the end of its chain within 20 links (`cut`), since its end may be a deleted memory. A row the
  page's budget stops at (`cut` and `budget`) is not skipped: the page ends before it, and the next page, with a fresh
  budget, starts at it. A row retired by itself (a decay, an expiry) names itself and stays listed.

## Listing

- `listRetiredMemories` pages `by_userId_retiredAt` (newest first, at most 50 a page). It names the replacing row's
  text and a bot only when the caller owns them, and never returns evidence quotes (those stay behind
  `getMemorySource` and its lock checks).
- The Markdown export reads active rows only and does not include retired ones; the GDPR export includes every row.

## Bringing back

- `bringBackMemory` (rate-limited as `memory/update`) refuses a row that is gone, another user's (NOT_FOUND under
  RLS) or not retired. It clears the three columns, sets `lastConfirmedAt`/`updatedAt` and `restoredAt` to now, lifts a
  confidence below `BROUGHT_BACK_CONFIDENCE` (one decay step above the retirement line), drops a `validUntil` already
  past (bringing it back is the newest statement that it holds), redacts the text again, and re-embeds it through
  `reembedRewordedMemory`.
- **Current version** (`currentSuccessor`): the list's "Now remembered as" and the swap both use the version current
  now, `supersededBy` followed past rows retired since (A → B → C gives C, at most 20 links per row, and at most
  `PAGE_SUCCESSOR_HOPS` (200) for one page of the list; a cached result keeps its link count, so a row that reaches the
  current version through another row's walk is held to the same 20 as the bring-back's own walk, and a walk stopped
  by that limit caches nothing, so a nearer row of the same chain still reaches the end on its own; a row whose walk the page's budget cut is not cached, and the
  page ends before it, see above). The current version's text is redacted as the row's own is, and shows
  nothing when only a secret is left. Rows of a page that share a chain
  read it once (`successorCache`). A chain that ends at a row retired by itself, leaves the caller's rows, loops or
  reaches a deleted row has none: no text, no swap.
- **Swap** (`replacesSuccessor`): only when the row links straight to the current version (one link) with a same-fact
  reason (`revised`, `contradicted`, `brought_back_over`). Bringing it back says that version is wrong, so it is
  retired in the same write as `brought_back_over`, pointing at the brought-back row; bringing that one back swaps
  them again, so exactly one version is current after each step. Only while the current version is the caller's own
  active, unpinned row in the same scope, was not rewritten after the link into it (`updatedAt` later than the link's
  `retiredAt`, or either unknown: an import merge, an extraction UPDATE, a reflection patch or an edit), and absorbed
  no other row's fact (`holdsOtherFacts`: one `.first()` per absorbing reason (merged, compressed, decayed, expired, none recorded) on
  `by_userId_supersededBy_retiredReason`, stopping at the first hit, each charged to the page's budget; a hit or a
  spent budget counts as absorbed).
  A longer chain never swaps: a version mid-chain may have taken a fact in place and handed it on, and its own
  `updatedAt` was overwritten when it was itself retired, so A → B (an import adds to B) → C keeps C active beside A.
  The list's `replacesCurrent` follows the same rule, and the button reads "Bring back (replaces the current
  version)".
- **Secret-only rows**: a row whose text redacts to nothing is listed with `canBringBack: false` and no text ("Contains
  only a secret, can't be restored"), and `bringBackMemory` refuses it.
- **Protect**: a merged, compressed, expired, decayed or duplicate row's successor holds other facts too and stays
  active, as does one with a merge, promotion, compression or duplicate on its chain. Every brought-back row is left alone for `RESTORED_PROTECTION_MS` (30 days, `reflection-logic.ts`):
  reflection does not read it at all (`loadReflectionInputs`), so it is neither decayed, expired, revised, promoted
  nor merged, as survivor or absorbed; `applyReflectionOps` skips every op on it, so a run planned before the
  bring-back cannot undo it; the expiry pages skip it; compression neither reads it nor saves a summary that names it: `saveMemoryBatch` checks every source before
  inserting, and a batch with a source restored or retired since writes nothing. Extraction still revises it from a new statement of the person's own.
- The settings list reads again from its first page after a bring-back or any other change on the page (the pages
  are remounted and the pages read before are dropped from the cache), so a row retired again shows, and no row is
  skipped or repeated. Focus goes to the section's visible toggle once the row's button is gone. "Show more" sits below
  the pages, waits (busy) while the last page shown is still being read again, so it never pages from a cursor of a
  copy read before the list started over, reads the next page once (the page mounts on that answer; only the first page reads again on mount), and
  stays mounted (busy) while it loads, so keyboard focus stays on it; when the last page
  arrives and the button goes, focus moves to that page's first row with a button, or to its last row when none has one (only secret-only rows); only while "Show more" still held focus when the page
  arrived, so a person who moved on while it loaded keeps their place.
- It works with memory off, like edit and delete: it is the person's own data. The settings section sits with the
  memory list, which shows only while memory is on.
