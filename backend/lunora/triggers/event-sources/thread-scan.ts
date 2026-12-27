/**
 * Which rows of a thread count as a reply, and where the next scan starts.
 *
 * Rows are ordered by `(order, stepOrder)`. A row still `pending` (a reply being written) is a barrier: nothing
 * at or after it is looked at, so the reply is seen once, when it has settled, and never half-written. A row
 * that has been `pending` since before the stream timeout (`stuckBefore`) will never settle on its own, so it
 * is no barrier and no reply: the rows after it are scanned.
 * Tool rows and failed rows are skipped; so are the watcher's own messages.
 */
import type { ThreadScan } from "./types";
import { cutText } from "../../lib/cut-text";

export interface ScanRow {
    _id: string;
    /** When the row was written (ms); read for a `pending` row only. */
    createdAt?: number;
    order: number;
    /** `message.role`. */
    role?: string;
    status: string;
    stepOrder: number;
    text?: string;
    tool: boolean;
    userId?: string;
}

/** Longest reply excerpt handed to the run. */
export const REPLY_EXCERPT_CHARS = 500;

const isAfter = (row: ScanRow, after: { order: number; stepOrder: number }): boolean =>
    row.order > after.order || (row.order === after.order && row.stepOrder > after.stepOrder);

const isReply = (row: ScanRow, watcherId: string): boolean =>
    !row.tool && row.status === "success" && (row.role === "assistant" || (row.role === "user" && row.userId !== watcherId));

const isStuck = (row: ScanRow, stuckBefore: number | undefined): boolean =>
    row.status === "pending" && stuckBefore !== undefined && row.createdAt !== undefined && row.createdAt < stuckBefore;

/**
 * `rowsAscending` is ordered by `(order, stepOrder)`. With no `after` this is a first look: it finds the baseline and reports no reply.
 * A `pending` row created before `stuckBefore` is treated as abandoned.
 */
export const scanThreadRows = (
    rowsAscending: ScanRow[],
    after: { order: number; stepOrder: number } | undefined,
    watcherId: string,
    stuckBefore?: number,
): ThreadScan => {
    const live = rowsAscending.filter((row) => !isStuck(row, stuckBefore));
    const barrier = live.findIndex((row) => row.status === "pending");
    const settled = barrier === -1 ? live : live.slice(0, barrier);
    const fresh = after === undefined ? settled : settled.filter((row) => isAfter(row, after));
    // A first look has no replies to wait for: everything there now is history, so the baseline is the newest settled
    // row even when a reply still being written sits before it (else that reply, once settled, would let older ones fire).
    // With nothing settled at all it points just before the oldest row, never at "nothing".
    const last = after === undefined ? live.findLast((row) => row.status !== "pending") : fresh.at(-1);
    const oldest = after === undefined && last === undefined ? live[0] : undefined;
    const reply = after === undefined ? undefined : fresh.findLast((row) => isReply(row, watcherId));
    // A first look whose baseline passes a reply still being written: what a reader that must still report that reply, once it has
    // settled, takes instead. The newest settled row before the unsettled one, or just before it when nothing settled precedes it.
    const heldBy = after === undefined && barrier !== -1 ? live[barrier] : undefined;
    const settledRow = heldBy ? settled.at(-1) : undefined;
    const settledBaseline = heldBy
        ? { order: settledRow?.order ?? heldBy.order, stepOrder: settledRow ? settledRow.stepOrder : heldBy.stepOrder - 1 }
        : undefined;
    const baseline = oldest ? { order: oldest.order, stepOrder: oldest.stepOrder - 1 } : last && { order: last.order, stepOrder: last.stepOrder };
    const differs =
        settledBaseline !== undefined &&
        (baseline === undefined || settledBaseline.order !== baseline.order || settledBaseline.stepOrder !== baseline.stepOrder);

    const replyText = reply?.text ?? "";

    return {
        ...(baseline && { baseline }),
        ...(differs && { settledBaseline }),
        ...(reply && {
            reply: {
                id: reply._id,
                // Only a reply that was cut says how long it was: the event watchers, which show the same excerpt, are unchanged for a short one.
                ...(replyText.length > REPLY_EXCERPT_CHARS && { length: replyText.length }),
                text: cutText(replyText, REPLY_EXCERPT_CHARS),
            },
        }),
    };
};
