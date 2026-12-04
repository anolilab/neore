import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import type { ActionCtx as ActionContext } from "../_generated/server";
import { pathTooLongError } from "./branch-rows";
import type { SettledRow } from "./settled-scan";
import { newSettledScan, scanSettledPage, SETTLED_SCAN_MAX_PAGES, SETTLED_SCAN_PAGE } from "./settled-scan";

/**
 * The last finished reply on a thread's active path (`lastSettledMessageId`), from an action: one bounded query a page
 * (`settledPage`), so no transaction reads more than the byte budget however large the rows are (the single query reads every page in
 * one transaction, which a chat of rows near the 2 MB maximum can push past what a transaction may read). Only the small projection of each
 * row is kept between pages, never its body, so a message that spans several byte-cut pages is still judged whole.
 *
 * The ceiling counts rows (`maxPages` pages of `pageSize`), not pages, because a page ends early once its rows pass the byte budget: a path
 * past it is unknown, so `null`, or the typed `pathTooLongError` with `refuseTooLong`, as the single query answers.
 */
export const settledMessageIdByPaging = async (
    context: Pick<ActionContext, "runQuery">,
    args: { maxPages?: number; pageSize?: number; refuseTooLong?: boolean; threadId: Id<"threads"> },
): Promise<string | null> => {
    const scan = newSettledScan();
    const ceilingRows = (args.maxPages ?? SETTLED_SCAN_MAX_PAGES) * (args.pageSize ?? SETTLED_SCAN_PAGE);
    let from: Id<"messages"> | undefined;
    // The steps taken so far by a descent to the path's newest row that ran out of its byte budget (`settledPage`'s `descending`):
    // such a page holds no rows, and the next one continues the descent. The step ceiling counts across them, so they end.
    let descentSteps: number | undefined;
    let read = 0;

    do {
        // The whole path is read, because an older unanswered call cuts the fork below a newer settled reply. When the budget runs
        // out first the answer is unknown, and no fork end is better than one that might carry an unfinished call.
        if (from !== undefined && read >= ceilingRows) {
            if (args.refuseTooLong === true) {
                throw pathTooLongError();
            }

            return null;
        }

        const page: { descending?: number; next: Id<"messages"> | null; read: number; rows: SettledRow[]; tooLong: boolean } = await context.runQuery(
            internal.agent.branches.settledPage,
            { descentSteps, fromMessageId: from, pageSize: args.pageSize, threadId: args.threadId },
        );

        // A path too long to find the leaf of is as unknown as one too long to scan.
        if (page.tooLong) {
            if (args.refuseTooLong === true) {
                throw pathTooLongError();
            }

            return null;
        }

        descentSteps = page.descending;
        from = page.next ?? undefined;

        // Still looking for the newest row: nothing to scan yet.
        if (descentSteps !== undefined) {
            continue;
        }

        read += page.read;
        scanSettledPage(scan, page.rows, from !== undefined);
    } while (from !== undefined);

    return scan.settledId;
};
