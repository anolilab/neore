/**
 * A chat's active path, read once under one byte budget: the one reader behind the copy of a shared chat (`chat/copy-shared-chat.ts`)
 * and the snapshot draft (`chat/lib/snapshot-draft.ts`), so the budget rules live in one place.
 */
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx as QueryContext } from "../_generated/server";
import { approxRowBytes } from "../admin/shard-footprint-logic";
import type { ByteMeter } from "./branch-rows";
import { FORK_READ_BYTES, isPathTooLong, LEAF_DESCENT_MAX_STEPS, pathPageBefore, resolveLeafRowBounded, walkPath } from "./branch-rows";
import { getMaxMessage } from "./messages";

/**
 * The thread's active path, newest first, at most `maxRows + 1` rows and {@link FORK_READ_BYTES} of stored bytes in one transaction.
 * `complete` is false when either ended the read, so a caller refuses a chat past its caps with a typed error and never leaves it to the
 * transaction's own read limit. A branched chat is read along the path its owner is looking at; a stored leaf that no longer exists is
 * found from the top under the same budget.
 */
export const readActivePathBounded = async (
    context: QueryContext,
    threadId: Id<"threads">,
    activeLeafMessageId: string | undefined,
    maxRows: number,
): Promise<{ complete: boolean; rows: Doc<"messages">[] }> => {
    const meter: ByteMeter = { limit: FORK_READ_BYTES, used: 0 };
    const limit = maxRows + 1;
    let start: Doc<"messages"> | null;

    try {
        start = activeLeafMessageId
            ? ((await resolveLeafRowBounded(context, threadId, activeLeafMessageId, LEAF_DESCENT_MAX_STEPS, meter)) as Doc<"messages"> | null)
            : ((await getMaxMessage(context, threadId)) as Doc<"messages"> | null);
    } catch (error) {
        // A descent that spends the budget is a chat too long to read, not a thrown transaction limit.
        if (isPathTooLong(error)) {
            return { complete: false, rows: [] };
        }

        throw error;
    }

    if (!start) {
        return { complete: true, rows: [] };
    }

    // `walkPath` charges the leaf as its first row, and the descent has already charged it: counted once.
    if (activeLeafMessageId) {
        meter.used -= approxRowBytes(start);
    }

    const { next, rows } = activeLeafMessageId
        ? await walkPath(context, threadId, start, { limit, meter })
        : await pathPageBefore(context, threadId, start, { limit, meter });

    // `next === null` only says the read reached the start of the path: the last read can still have taken the meter past its limit
    // (the budget is checked between reads), and a read that did is not within the budget whatever it found after it.
    return { complete: next === null && meter.used <= meter.limit, rows: rows as Doc<"messages">[] };
};
