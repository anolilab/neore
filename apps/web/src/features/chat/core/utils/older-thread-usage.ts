import type { ReturnOf } from "@lunora/react";
import type { api } from "@neore/backend/api";

type UsagePage = ReturnOf<typeof api.agent.threads.getThreadUsage>;

export type TokenTotals = Pick<UsagePage, "cachedInputTokens" | "inputTokens" | "outputTokens" | "reasoningTokens" | "totalTokens">;

/** What was counted of a chat's rows above its first page: the totals, and the newest row in them. */
export interface CountedUsage {
    newestMessageId?: string;
    totals: TokenTotals;
}

/** Pages read above the first one: a very long chat's meter covers its most recent thousand or so rows. */
export const MAX_USAGE_PAGES = 10;

const NONE: TokenTotals = { cachedInputTokens: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 };

export const addTokens = (a: TokenTotals, b: TokenTotals): TokenTotals => {
    return {
        cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens,
        inputTokens: a.inputTokens + b.inputTokens,
        outputTokens: a.outputTokens + b.outputTokens,
        reasoningTokens: a.reasoningTokens + b.reasoningTokens,
        totalTokens: a.totalTokens + b.totalTokens,
    };
};

/**
 * The usage of the rows above a chat's first page. With what was `counted` before, only the rows that left the first page since are
 * read and the rest is added to them; should the row counted last be gone, everything is counted again.
 */
export const countOlderUsage = async (
    readPage: (args: { cursor: string; stopAtMessageId?: string }) => Promise<UsagePage>,
    startCursor: string,
    counted?: CountedUsage,
): Promise<CountedUsage> => {
    let cursor = startCursor;
    let totals = NONE;
    let newestMessageId: string | undefined;

    for (let index = 0; index < MAX_USAGE_PAGES; index += 1) {
        const page = await readPage({ cursor, ...(counted?.newestMessageId !== undefined && { stopAtMessageId: counted.newestMessageId }) });

        totals = addTokens(totals, page);
        newestMessageId ??= page.newestMessageId;

        if (page.reachedCounted && counted) {
            return { newestMessageId: newestMessageId ?? counted.newestMessageId, totals: addTokens(totals, counted.totals) };
        }

        if (page.isDone || !page.continueCursor) {
            break;
        }

        cursor = page.continueCursor;
    }

    return { ...(newestMessageId !== undefined && { newestMessageId }), totals };
};
