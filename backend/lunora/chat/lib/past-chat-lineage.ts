/**
 * Which matching rows past-chat search may list (`chat/past-chats.ts`), as far as a chat's lineage decides it: a chat a
 * person types into is a source by itself; an untagged one (a branch or side chat) is one when a chain of copy links
 * reaches a source within {@link PAST_CHAT_LINEAGE_DEPTH} untagged chats. Each untagged chat on the way costs one
 * `threadRelationships` read, and a search makes at most `budget` of them.
 *
 * The budget never changes an answer that fits in it. Every chat's links are read at most once, and a read is made only
 * for a row the search is sure to reach with no earlier row whose words it may repeat: one that still lists, however the
 * rows before it that are not judged yet turn out. Those rows are judged a level at a time, the first link of each before
 * any second one, so a direct copy behind deep chains is reached before the chains spend the budget. A search that needs no
 * more reads than the budget therefore makes the same reads, in another order, as one with no budget, and lists the same
 * rows; only past the budget is a chat left unjudged, which lists nothing (fail closed).
 */

/** Untagged chats a chain may pass through to reach its source; a longer chain is no source. */
export const PAST_CHAT_LINEAGE_DEPTH = 8;

/** One matching row, in the order the search ranks it: its chat, and what makes two copies of one prompt the same (`copyKey`). */
export interface LineageRow {
    key: string;
    threadId: string;
}

export interface LineageGraph {
    /** A chat judged with no read: `"yes"` or `"no"` by its kind, `undefined` when only its copy links can say. */
    judgedWithoutLinks: (threadId: string) => "no" | "yes" | undefined;
    /** The chats this one was copied from that the search may list: the one read a chat costs. */
    readParents: (threadId: string) => Promise<ReadonlyArray<string>>;
}

type Within = number | "budget" | "over";

/**
 * A judge for one search: what it learned (each chat's distance to a source, its links) carries over from the first index
 * window to the wider one, and both share `budget`.
 */
export const createLineageJudge = (graph: LineageGraph, budget: number) => {
    // Reads that cost nothing again: a chat's listable parents, once read.
    const parents = new Map<string, ReadonlyArray<string>>();
    // Untagged chats on a chain to a source: how many reads that chain takes, exact.
    const exact = new Map<string, number>();
    // A chat's distance is known to be more than this many reads.
    const above = new Map<string, number>();
    // A candidate chat's outcome: listed or not. A chat the budget cut short lists nothing once the depth cap is reached.
    const verdicts = new Map<string, boolean>();
    let reads = 0;

    // The chat's distance to a source if it is at most `limit`, `"over"` if it is more, `"budget"` if a read was refused.
    const within = async (threadId: string, limit: number): Promise<Within> => {
        const known = graph.judgedWithoutLinks(threadId);

        if (known !== undefined) {
            return known === "yes" ? 0 : Infinity;
        }

        const distance = exact.get(threadId);

        if (distance !== undefined) {
            return distance <= limit || distance === Infinity ? distance : "over";
        }

        if (limit <= 0 || (above.get(threadId) ?? 0) >= limit) {
            return "over";
        }

        let ups = parents.get(threadId);

        if (ups === undefined) {
            if (reads >= budget) {
                return "budget";
            }

            reads += 1;
            ups = await graph.readParents(threadId);
            parents.set(threadId, ups);
        }

        let best = Infinity;
        let over = false;
        let refused = false;

        for (const parent of ups) {
            const found = await within(parent, limit - 1);

            if (typeof found === "number") {
                best = Math.min(best, found + 1);
            } else if (found === "over") {
                over = true;
            } else {
                refused = true;
            }
        }

        // A parent left "over" is farther than `limit - 1`, so the nearest one found is the nearest there is; a refused one
        // may be nearer, so the chain found is then only a chain, not remembered as the shortest.
        if (best <= limit) {
            if (!refused) {
                exact.set(threadId, best);
            }

            return best;
        }

        if (refused) {
            return "budget";
        }

        if (!over) {
            exact.set(threadId, Infinity);

            return Infinity;
        }

        above.set(threadId, limit);

        return "over";
    };

    // Judges the chat as far as `limit` reads; settles its verdict once known, or at the depth cap. A refused read leaves it
    // open below the cap, as a chain longer than `limit` does: a deeper level may prove it through a parent whose links are
    // already read. At the cap a chat still open lists nothing (fail closed).
    const judge = async (threadId: string, limit: number): Promise<void> => {
        const found = await within(threadId, limit);

        if (typeof found === "number") {
            verdicts.set(threadId, found <= PAST_CHAT_LINEAGE_DEPTH);
        } else if (limit >= PAST_CHAT_LINEAGE_DEPTH) {
            verdicts.set(threadId, false);
        }
    };

    const verdictOf = (threadId: string): boolean | undefined => {
        const known = graph.judgedWithoutLinks(threadId);

        return known === undefined ? verdicts.get(threadId) : known === "yes";
    };

    /**
     * The indexes of `rows` to list, in order, at most `wanted`: each chat a source, each `key` once and none in `taken` (the
     * prompts of the chat the search answers in).
     */
    const select = async (rows: ReadonlyArray<LineageRow>, taken: ReadonlySet<string>, wanted: number): Promise<number[]> => {
        for (;;) {
            // The rows sure to be reached and to matter: fewer than `wanted` rows before could still list, and no earlier row
            // not judged yet holds the same words (it would make this one a copy if it lists).
            const sure: string[] = [];
            const keys = new Set(taken);
            const open = new Set<string>();
            let listed = 0;

            for (const row of rows) {
                if (listed + open.size >= wanted) {
                    break;
                }

                if (keys.has(row.key) || open.has(row.key)) {
                    continue;
                }

                const verdict = verdictOf(row.threadId);

                if (verdict === true) {
                    keys.add(row.key);
                    listed += 1;
                } else if (verdict === undefined) {
                    open.add(row.key);
                    sure.push(row.threadId);
                }
            }

            if (sure.length === 0) {
                break;
            }

            // A level at a time across them: every chat's first link before any second one.
            for (let limit = 1; limit <= PAST_CHAT_LINEAGE_DEPTH; limit += 1) {
                for (const threadId of sure) {
                    if (verdictOf(threadId) === undefined) {
                        await judge(threadId, limit);
                    }
                }
            }
        }

        const keys = new Set(taken);
        const chosen: number[] = [];

        for (const [index, row] of rows.entries()) {
            if (chosen.length >= wanted) {
                break;
            }

            if (!keys.has(row.key) && verdictOf(row.threadId) === true) {
                keys.add(row.key);
                chosen.push(index);
            }
        }

        return chosen;
    };

    return { reads: () => reads, select };
};
