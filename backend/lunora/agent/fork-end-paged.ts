import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import type { ActionCtx as ActionContext } from "../_generated/server";
import { forkEnd } from "./branch-tree";
import { pathTooLongError } from "./branch-rows";

/** The pages `forkEndByPaging` reads while it looks for the target (`resolveForkEnd`'s ceiling: 25 pages of 200 rows), and the rows of a full page. */
const TARGET_MAX_PAGES = 25;
const TARGET_PAGE_ROWS = 200;

/**
 * Where a fork ends, from an action: pages the active path newest first (`forkEndPage`, one bounded query a page), as the copy pages it
 * (`cloneThread`). The display position (`branchPoint`) is counted from the TOP of the path, so the walk goes there even when the target is
 * the newest message, which is found on the first page. Only the search for the target has a ceiling: a target deeper than `maxPages`
 * full pages of rows throws `pathTooLongError`, a path that is merely long does not. The ceiling counts rows, not pages, because a page
 * ends early once the rows it read pass the byte budget (`forkEndPage`): chats with large rows are searched as deep as small ones. `null` when the target is not on the path or the thread is empty.
 * No `messageId` ends the fork at the newest row (a thread-level fork).
 */
export const forkEndByPaging = async (
    context: Pick<ActionContext, "runQuery">,
    args: { maxPages?: number; messageId?: string; pageSize?: number; threadId: Id<"threads"> },
): Promise<{ endId: Id<"messages">; index: number } | null> => {
    const newestFirst: { _id: string; order: number; role?: string }[] = [];
    let found = args.messageId === undefined;
    let fromMessageId: Id<"messages"> | undefined;
    // The steps taken so far by a descent to the path's newest row that ran out of its byte budget: its pages carry no rows, and the
    // next one continues it (`forkEndPage`'s `descending`). The step ceiling counts across them, so they end.
    let descentSteps: number | undefined;
    const ceilingRows = (args.maxPages ?? TARGET_MAX_PAGES) * (args.pageSize ?? TARGET_PAGE_ROWS);

    do {
        if (!found && newestFirst.length >= ceilingRows) {
            throw pathTooLongError();
        }

        const page: { descending?: number; next: Id<"messages"> | null; rows: { _id: string; order: number; role?: string }[] } = await context.runQuery(
            internal.agent.branches.forkEndPage,
            { descentSteps, fromMessageId, pageSize: args.pageSize, threadId: args.threadId },
        );

        newestFirst.push(...page.rows);
        found ||= page.rows.some((row) => row._id === args.messageId);
        descentSteps = page.descending;
        fromMessageId = page.next ?? undefined;
    } while (fromMessageId !== undefined);

    const end = forkEnd(newestFirst.toReversed(), args.messageId === undefined ? undefined : { messageId: args.messageId });

    return end ? { endId: end.endId as Id<"messages">, index: end.index } : null;
};
