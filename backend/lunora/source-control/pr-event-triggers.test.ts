/** A pull request event stamps the linked chat, whichever writer makes it; a poll that found nothing new does not. */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";

const OWNER = "user-owner";
const DAY = 24 * 60 * 60 * 1000;

let harness: ReturnType<typeof lunoraTest>;
let threadId: string;
let linkId: string;

const eventAt = async (): Promise<number | undefined> => {
    const thread: { pullRequestEventAt?: number } = await harness.run(async (ctx: any) => await ctx.db.get("threads", threadId));

    return thread.pullRequestEventAt;
};

/** Writes to the link a day later, and answers whether the chat was stamped then. */
const stampedBy = async (patch: Record<string, unknown>): Promise<boolean> => {
    vi.advanceTimersByTime(DAY);
    await harness.run(async (ctx: any) => await ctx.db.patch("pullRequestThreads", linkId, patch));

    return (await eventAt()) === Date.now();
};

beforeEach(async () => {
    vi.useFakeTimers({ now: 100 * DAY, toFake: ["Date"] });
    harness = lunoraTest(schema as never);
    threadId = await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "Linked", userId: OWNER }));
    linkId = await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("pullRequestThreads", {
                createdAt: Date.now(),
                kind: "linked",
                number: 7,
                repository: "acme/app",
                threadId,
                title: "Fix",
                url: "https://github.com/acme/app/pull/7",
                userId: OWNER,
            }),
    );
});

afterEach(() => {
    harness.close();
    vi.useRealTimers();
});

describe("pull request event triggers", () => {
    it("stamps the chat when it is linked, when the request changes state, and when it merges", async () => {
        expect(await eventAt()).toBe(100 * DAY);
        // The first read of the state only learns what the link already meant.
        expect(await stampedBy({ state: "open", stateCheckedAt: 1 })).toBe(false);
        expect(await stampedBy({ stateCheckedAt: 2 })).toBe(false);
        expect(await stampedBy({ state: "closed", stateCheckedAt: 3 })).toBe(true);
        expect(await stampedBy({ mergedAt: 4 })).toBe(true);
        expect(await stampedBy({ mergeSettledAt: 5 })).toBe(false);
    });

    it("leaves a chat alone whose delete has started", async () => {
        await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { deletingAt: 1 }));

        expect(await stampedBy({ mergedAt: 4 })).toBe(false);
    });
});
