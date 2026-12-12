# Retired memories

How a memory stops being current, and how the person brings it back (`backend/lunora/memory/retired.ts`).

## Retiring

- Every retirement goes through `supersedeMemory`, which takes a required reason. It writes `retiredReason` and
  `supersededBy`, and `retiredAt` unless the list would hide the row (below), so a retired row can lack a timestamp.
  It clears the row's `embeddingId` link and deletes the vector's row in the same transaction, before it commits; the
  vector index follows that delete after the commit. If the delete fails, the same transaction records it in
  `memoryCleanups` for a retry, so a retired row's vector may still be pending removal.
- Reasons: `revised` (extraction's belief revision, the import's supersede, a requested save that matched a known
  row, and a reflection UPDATE, which writes the combined wording into the newer row), `merged` (a reflection merge,
  and a promotion of repeated activities), `compressed`, `expired`, `decayed`, `contradicted` (only a reflection
  SUPERSEDE: the newer row contradicts the older), `duplicate` (a belief revision's IGNORE: one row only restated the
  other, which stands), `unconfirmed` (see below). Reflection reads the reason from the op's shape
  (`reflectionRetiredReason`). There is no `manual` reason: settings has no retire action, only delete.
- `unconfirmed`: nightly reflection retires a row by itself once it is *mentioned once* (`memory-status.md`) and has
  gone 60 days (`UNCONFIRMED_RETIRE_AFTER_MS`) since its last write, `lastConfirmedAt` or `updatedAt` (an unpin), and
  never from before `UNCONFIRMED_COUNTED_SINCE` (2026-11-30): a row last confirmed before the status was shown has its
  60 days counted from that day, so nothing is retired before 2027-01-29 (`retiresUnconfirmed`). Never a stated row, one
  with two sources or an unknown count, a summary or promotion without counted sources, a pinned row, or one brought
  back within `RESTORED_PROTECTION_MS`; a bring-back or an edit sets `lastConfirmedAt`, so the 60 days start again.
  Like expiry it reads every active row of a scope page by page (`loadExpiredMemoriesPage`), leaves a row the night's
  writes merge, promote, revise or decay to them, writes in the bounded retirement batches, and is checked again in the
  write (`applyReflectionOps`), so a confirmation, pin or edit after the plan keeps the row. The reason is stable:
  other code reads the literal.
- Rows retired before these columns get `retiredAt` from the `backfill-memory-retired-at` migration (their last write,
  else their creation time) and no reason; the list shows "reason not recorded".
- A compression's sources point at the summary that names them (`evidenceFrom`, else the first one saved), so deleting
  or forgetting that summary erases them as its older versions (`eraseOlderVersions`, through `deleteMemoryRows`), with
  their vectors and digest entries. The other way round, the forget tool's confirm never follows a `compressed` link
  (`deleteForgotten`): a fact compressed after the lookup is reported as merged away, and its summary, which holds
  other facts too, is neither offered as its version nor deleted. A row retired by itself with no reason (retired before reasons were kept: it may
  be a compression source whose summary is already gone, which nothing ties to it) or as `compressed` (a compression
  that saved nothing) is never listed and never brought back (`hiddenRetiredRow`, `retired-row.ts`). Such a row gets no
  `retiredAt` (`supersedeMemory`, and the backfill skips it), so it never enters the list's index; as a backstop the
  list reads on (at most four reads a page, each asking only for the rows still missing, so a page never passes the size
  asked and the cursor stays exact) until a page has rows to show or the list ends. A page can still come back empty
  with `isDone: false` (four reads of kept-back rows, or a budget spent on them): a reader follows `continueCursor`
  until `isDone` is true, whatever a page holds.
- Clear all (`clearAllUserMemories`, an action) removes every memory row that existed when it began, retired ones
  included, and every digest of the user, whenever it was written (one written during the clear may still quote a
  deleted memory, and digests are made again): one `clearMemoriesBatch` write of 500 after the other, walking the rows
  once by a cursor. The walk is by type, so an edit that changes a row's type can move it behind the cursor: a pass
  that reached the end starts again from the first row, and the clear is done only once a whole pass deletes nothing.
  `startedAt` is the first write's time; a memory learned meanwhile stays. It stops early at 40 writes (the Free plan's
  50 subrequests), starts no further write once 20 seconds have passed, and stops when a later write fails; it then
  returns how many memories and digests are left (`left`, counted within capped reads, `null` when that count could
  not be read either), and the settings show the failure with "Try again". A failed first write deletes nothing and
  throws: the settings show the failure without "Try again", and the button stays. Nothing is hidden: what it did not
  reach stays stored and in use. An older version whose newer one a committed write already deleted is stored but not
  listed (its chain ends at a deleted memory); a new Clear all removes it. "Try again" is a new press with a new
  cutoff, like pressing Clear all again: it removes what is there then. A vector delete that fails is recorded for a
  retry in its write, as for any delete.
- Erase retired memories (`eraseRetiredMemories`, an action) removes every retired row of the user, the rows the list
  hides included: before sources pointed at their summary, a compression retired each source by pointing it at itself,
  so deleting such a summary never reaches its sources, and no stored link tells which summary of a run a source fed.
  It walks the rows as Clear all does (`clearMemoriesBatch` with `retiredOnly`, 200 rows a write, the same write and
  time limits), and each retired row goes through `deleteMemoryRows`: its vector, its older versions and its digest
  entries by `digestAfterRemoval`, so a digest that drew on one loses its summary, as does any digest saved without
  `sourceIds`. Current memories and the other digests stay. A write takes one page of 100 digests; the rest, and older
  versions past its budget, go through `memoryCleanups` records the cleanup job works after the erase returns, as for
  any delete, so `done` speaks of the rows, and a digest may lose its entries a little later.
- When a pass reaches the end, the erase reads the retired index (`by_userId_supersededBy`, `countMemoriesToClear`): none
  left created before it began, and it is done; a row retired or moved behind the walk meanwhile, and it starts again
  from the first row, as Clear all does, until the index has none or a whole pass from the first row erased nothing.
  Each index read counts as a write against the limits, and one that fails never counts as done. Stopped early, it returns `left` from that index and a `cursor`;
  settings keeps the cursor (component state, not across a reload) for "Try again", for a retry whose own call failed,
  and for the next press of the button, and drops it once an erase is done, or after two failures in a row from it (the next erase starts from the first row). A stop with `left: 0` counts as done: it says none are left and offers no "Try again". One bulk action runs at a time, Clear all or an erase: a dialog's confirm or a toast's "Try again" pressed while either runs does nothing (marked running when pressed, not in `onMutate`, a tick later). A toast's "Try again" acts only while no erase began after it, and the toasts of a stopped erase are dismissed as soon as another erase starts. When an erase settles, `notifyNative` tells the desktop shell, which shows it only while its window is not focused.
- Settings offers it while `getMemoryStats.retired`, read from the same index up to 2,000 rows, is above zero, and when
  the stats could not be read. The confirmation names the count, with a trailing "+" only when the retired read stopped at
  its cap (`retiredCapped`; `capped` is either read, for Clear all's sum), and no number only when the stats failed.
- Clear all is offered whenever anything is stored, with memory on or off: a memory, a retired row
  (`getMemoryStats.retired`, so a secret-only retired row can always be removed) or a digest (`hasDigests`). The stats
  are read with memory off too. A failed stats read is shown as an error with "Try again", never as nothing stored:
  Clear all stays offered, and its confirmation names no count. The count comes from one read that stops at 2,000 rows (`capped`); past it the dialog
  says "2000+", never fewer than it deletes.
- No sweep deletes retired rows. A delete of a memory still removes the older rows that point at it
  (`deleteMemoryRows`): 100 in its own write, the rest through a follow-up job (`eraseOlderVersions`), so for a long
  history some older versions remain until that job finishes. Until then a row whose chain ends at a memory that no
  longer exists, however long the chain (`currentSuccessor` marks it `deleted`), is not listed, and bringing it back
  is refused: a bring-back would cut the link the job finds it and the versions older than it by. So is a row whose
  walk cannot reach the end of its chain within 20 links (`cut`), since its end may be a deleted memory, and a row
  whose chain ends at a row the list hides (`hidden`: `hiddenRetiredRow`, possibly a source of a deleted summary). A row the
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
- **Only the row asked for.** A bring-back writes the row it brings back and no other. Whatever replaced it is left
  unchanged, since no row records what a newer version's text took in (a reflection UPDATE, for one, writes merged
  wording into the newer row and retires the older in the same write): a newer version that was active stays active
  beside it, and the person deletes the one they don't want; one that had retired since stays retired.
- **Current version** (`currentSuccessor`): the list's "Now remembered as" follows `supersededBy` past rows retired
  since (A → B → C gives C, at most 20 links per row, and at most `PAGE_SUCCESSOR_HOPS` (200) for one page of the
  list). A cached result keeps its link count, the reads a walk from that row makes to the end of its chain (a row
  retired by itself, where a chain can end, reads none), so a row that reaches the end through another row's walk is
  held to the same 20 as the bring-back's own walk; a walk stopped by that limit caches nothing, so a nearer row of the
  same chain still reaches the end on its own; a row whose walk the page's budget cut is not cached, and the page ends
  before it, see above. The current version's text is redacted as the row's own is, and shows nothing when only a
  secret is left. Rows of a page that share a chain read it once (`successorCache`). A chain that ends at a row retired
  by itself, leaves the caller's rows, loops or reaches a deleted row has no current version.
- **Secret-only rows**: a row whose text redacts to nothing is listed with `canBringBack: false` and no text ("Contains
  only a secret, can't be restored"), and `bringBackMemory` refuses it.
- **Protect**: every brought-back row is left alone for `RESTORED_PROTECTION_MS` (30 days, `reflection-logic.ts`):
  reflection does not read it at all (`loadReflectionInputs`), so it is neither decayed, expired, revised, promoted
  nor merged, as survivor or absorbed; `applyReflectionOps` skips every op on it, so a run planned before the
  bring-back cannot undo it; the expiry pages skip it; compression neither reads it nor saves a summary that names it: `saveMemoryBatch` checks every source before
  inserting, and a batch with a source restored or retired since writes nothing. Extraction still revises it from a new statement of the person's own.
- The settings list reads again from its first page after a bring-back or any other change on the page (the pages
  are remounted and the pages read before are dropped from the cache), so a row retired again shows, and no row is
  skipped or repeated. A loaded page is never read again on its own (no refetch on window focus or reconnect): that
  would move its boundary under the cursor the next page was read from. Focus goes to the section's visible toggle once the row's button is gone. "Show more" sits below
  the pages, waits (busy) while the last page shown is still being read again, so it never pages from a cursor of a
  copy read before the list started over, reads the next page once (the page mounts on that answer; only the first page reads again on mount), and
  stays mounted (busy) while it loads, so keyboard focus stays on it; when the last page
  arrives and the button goes, focus moves to that page's first row with a button, or to its last row when none has one (only secret-only rows); only while "Show more" still held focus when the page
  arrived, so a person who moved on while it loaded keeps their place.
- It works with memory off, like edit and delete: it is the person's own data. The settings section sits with the
  memory list, which shows only while memory is on.
