/** The continuation of a chat deletion is retried without a cap: once the thread row is gone nothing else finds what it leaves. */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";
import { deleteAllForThreadIdAsync } from "./threads";
import { isThreadPurged } from "./grant-revision";
import { CLEANUP_RETRY } from "./thread-search-triggers";

const OWNER = "owner-a";

describe("deleteAllForThreadIdAsync's scheduled continuation", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(async () => {
        const { loadAllFunctions } = await import("../_generated/functions");

        await loadAllFunctions();
        harness = lunoraTest(schema as never);
    });

    afterEach(() => {
        harness.close();
    });

    it("is scheduled with the uncapped cleanup retry", async () => {
        const options = await harness.run(async (ctx: any) => {
            const threadId = await ctx.db.insert("threads", { title: "T", userId: OWNER });

            for (let order = 0; order < 3; order += 1) {
                await ctx.db.insert("messages", { order, status: "success", stepOrder: 0, threadId, tool: false, userId: OWNER });
            }

            const runAfter = vi.spyOn(ctx.scheduler, "runAfter");
            const page = await ctx.runMutation(deleteAllForThreadIdAsync, { limit: 1, threadId });

            return { call: runAfter.mock.calls[0], isDone: page.isDone };
        });

        expect(options.isDone).toBe(false);
        expect(options.call?.[3]).toStrictEqual({ retry: CLEANUP_RETRY });
    });

    it("writes the chat's purge mark with the first page, so a grant written while the pages run is refused", async () => {
        const marked = await harness.run(async (ctx: any) => {
            const threadId = await ctx.db.insert("threads", { title: "T", userId: OWNER });

            for (let order = 0; order < 3; order += 1) {
                await ctx.db.insert("messages", { order, status: "success", stepOrder: 0, threadId, tool: false, userId: OWNER });
            }

            await ctx.runMutation(deleteAllForThreadIdAsync, { limit: 1, threadId });

            return await isThreadPurged(ctx, threadId);
        });

        expect(marked).toBe(true);
    });
});
