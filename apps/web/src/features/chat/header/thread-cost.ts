/**
 * What a thread and the sub-agents it handed work to cost, by model. The backend sums a page of one thread at a time
 * (`backend/lunora/chat/thread-cost.ts`); this walks the pages and adds them up.
 */

export interface ModelUsagePage {
    cursor?: string;
    models: {
        byok: boolean;
        costMicrodollars: number;
        inputTokens: number;
        model?: string;
        outputTokens: number;
        unpricedSteps: number;
    }[];
}

export interface DelegatedThreads {
    threads: string[];
    /** The thread started more runs than one read lists. */
    truncated: boolean;
    /** Sub-agents whose cost cannot be read: a locked or deleted chat, or one that ran on a paired computer. */
    unread: number;
}

export interface CostTotals {
    byok: boolean;
    costMicrodollars: number;
    /** The part of `costMicrodollars` that sub-agents spent. */
    delegatedMicrodollars: number;
    tokens: number;
    unpricedSteps: number;
}

export interface ModelCost extends CostTotals {
    /** Absent for steps that name no model. */
    model?: string;
}

export interface ThreadCost {
    /** Costliest first. */
    models: ModelCost[];
    /** How many sub-agents' threads are in it. */
    subAgents: number;
    total: CostTotals;
    /** Some of the work is not counted: more sub-agents, or more messages, than are read. */
    truncated: boolean;
    unread: number;
}

/** Pages read in all. A page is 200 messages, so only a chat far past ordinary use reaches this; its sum is then marked as cut. */
export const MAX_COST_PAGES = 500;

/** Threads read at the same time: a chat with many sub-agents must not take every connection. */
const PARALLEL = 4;

const emptyTotals = (): CostTotals => {
    return { byok: false, costMicrodollars: 0, delegatedMicrodollars: 0, tokens: 0, unpricedSteps: 0 };
};

export const readThreadCost = async (
    threadId: string,
    /** `isGone`: whether a failed read says the chat can no longer be read (locked or deleted meanwhile), not that the read went wrong. */
    read: {
        isGone: (error: unknown) => boolean;
        delegated: () => Promise<DelegatedThreads>;
        page: (threadId: string, cursor: string | undefined) => Promise<ModelUsagePage>;
    },
): Promise<ThreadCost> => {
    const { threads, truncated, unread } = await read.delegated();
    let pagesLeft = MAX_COST_PAGES;
    let isCut = false;
    let gone = 0;
    const byModel = new Map<string | undefined, ModelCost>();
    const total = emptyTotals();

    const addThread = async (id: string): Promise<void> => {
        let cursor: string | undefined;

        do {
            if (pagesLeft === 0) {
                isCut = true;

                return;
            }

            pagesLeft -= 1;

            const page = await read.page(id, cursor);

            for (const { byok, costMicrodollars, inputTokens, model, outputTokens, unpricedSteps } of page.models) {
                const entry = byModel.get(model) ?? { ...emptyTotals(), ...(model !== undefined && { model }) };

                for (const sum of [entry, total]) {
                    sum.byok ||= byok;
                    sum.costMicrodollars += costMicrodollars;
                    sum.delegatedMicrodollars += id === threadId ? 0 : costMicrodollars;
                    sum.tokens += inputTokens + outputTokens;
                    sum.unpricedSteps += unpricedSteps;
                }

                byModel.set(model, entry);
            }

            cursor = page.cursor;
        } while (cursor !== undefined);
    };

    const waiting = [threadId, ...threads];
    const work = async (): Promise<void> => {
        for (let id = waiting.shift(); id !== undefined; id = waiting.shift()) {
            try {
                await addThread(id);
            } catch (error) {
                // A sub-agent's chat locked or deleted since the list was read is counted as unread. The chat itself has to be readable.
                if (id === threadId || !read.isGone(error)) {
                    throw error;
                }

                gone += 1;
            }
        }
    };

    await Promise.all(Array.from({ length: PARALLEL }, work));

    return {
        models: [...byModel.values()].toSorted((a, b) => b.costMicrodollars - a.costMicrodollars || b.tokens - a.tokens),
        subAgents: threads.length - gone,
        total,
        truncated: truncated || isCut,
        unread: unread + gone,
    };
};
