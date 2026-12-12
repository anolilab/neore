/**
 * A row retired by itself with no reason, or by a compression that saved nothing: it may be a compression's source
 * whose summary was deleted or forgotten, which nothing ties to it, so it is never listed or brought back. A decay or
 * an expiry recorded with its reason is listed. Shared by the list and bring-back (`retired.ts`), by
 * `supersedeMemory` (such a row gets no `retiredAt`, so it never enters the list's index) and by the
 * `backfill-memory-retired-at` migration (which leaves such a row without one too).
 */
export const hiddenRetiredRow = (row: { _id: string; retiredReason?: string | null; supersededBy?: string | null }): boolean =>
    row.supersededBy === row._id && ["compressed", null, undefined].includes(row.retiredReason);
