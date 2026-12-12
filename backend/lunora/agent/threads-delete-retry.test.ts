/** The continuation of a chat deletion is retried without a cap: once the thread row is gone nothing else finds what it leaves. */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";
import { deleteAllForThreadIdAsync, markThreadDeleting } from "./threads";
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

            // The continuation, not the job that writes the purge mark.
            const call = runAfter.mock.calls.find(
                (args: unknown[]) => !String((args[1] as { __lunoraRef?: string })?.__lunoraRef ?? "").includes("markThreadDeleting"),
            );

            return { call, isDone: page.isDone };
        });

        expect(options.isDone).toBe(false);
        expect(options.call?.[3]).toStrictEqual({ retry: CLEANUP_RETRY });
    });

    it("schedules the chat's purge mark with the first page, and the job writes it once the delete committed", async () => {
        const marked = await harness.run(async (ctx: any) => {
            const threadId = await ctx.db.insert("threads", { title: "T", userId: OWNER });

            for (let order = 0; order < 3; order += 1) {
                await ctx.db.insert("messages", { order, status: "success", stepOrder: 0, threadId, tool: false, userId: OWNER });
            }

            await ctx.runMutation(deleteAllForThreadIdAsync, { limit: 1, threadId });
            // Nothing is marked by the page itself: a page that throws must leave the chat unmarked.
            const before = await isThreadPurged(ctx, threadId);

            await ctx.runMutation(markThreadDeleting, { threadId });

            return { after: await isThreadPurged(ctx, threadId), before };
        });

        expect(marked).toStrictEqual({ after: true, before: false });
    });

    it("does not mark a chat that is live again", async () => {
        const marked = await harness.run(async (ctx: any) => {
            const threadId = await ctx.db.insert("threads", { title: "T", userId: OWNER });

            await ctx.runMutation(markThreadDeleting, { threadId });

            return await isThreadPurged(ctx, threadId);
        });

        expect(marked).toBe(false);
    });
});
