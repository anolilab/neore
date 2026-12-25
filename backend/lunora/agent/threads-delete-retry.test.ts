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

    const invitedThread = async (messages = 3): Promise<string> =>
        await harness.run(async (ctx: any) => {
            const threadId = await ctx.db.insert("threads", { title: "T", userId: OWNER });

            for (let order = 0; order < messages; order += 1) {
                await ctx.db.insert("messages", { order, status: "success", stepOrder: 0, threadId, tool: false, userId: OWNER });
            }

            await ctx.db.insert("threadInvites", {
                expiresAt: Date.now() + 86_400_000,
                invitedBy: OWNER,
                invitedEmail: "grantee@example.com",
                inviteToken: `token-${threadId}`,
                ownerId: OWNER,
                permission: "read",
                status: "pending",
                threadId,
            });

            return threadId;
        });

    /** How the chat stands: whether its delete is stamped, whether it refuses a grant, and whether that lapses. */
    const stateOf = async (threadId: string) =>
        await harness.run(async (ctx: any) => {
            const mark = await ctx.db.threadPurgeMarks.findFirst({ where: { threadId } });
            const thread = await ctx.db.get("threads", threadId);

            return {
                deleting: thread?.deletingAt !== undefined,
                lapses: typeof mark?.claimedUntil === "number",
                refuses: await isThreadPurged(ctx, threadId as never),
            };
        });

    /** A pass whose scheduler is down: it fails after the chat was claimed and stamped. */
    const failingPass = async (ctx: any, threadId: string): Promise<void> => {
        const runAfter = vi.spyOn(ctx.scheduler, "runAfter").mockRejectedValue(new Error("the scheduler is down"));

        try {
            await ctx.runMutation(deleteAllForThreadIdAsync, { limit: 1, threadId });
        } finally {
            runAfter.mockRestore();
        }
    };

    it("claims the chat with the first page, and the job makes the claim the purge mark once the delete committed", async () => {
        const threadId = await invitedThread();

        await harness.run(async (ctx: any) => await ctx.runMutation(deleteAllForThreadIdAsync, { limit: 1, threadId }));
        await expect(stateOf(threadId)).resolves.toStrictEqual({ deleting: true, lapses: true, refuses: true });

        await harness.run(async (ctx: any) => await ctx.runMutation(markThreadDeleting, { threadId }));
        await expect(stateOf(threadId)).resolves.toStrictEqual({ deleting: true, lapses: false, refuses: true });
    });

    it("gives its claim back when the pass fails, so the live chat can be shared again", async () => {
        const threadId = await invitedThread();

        await expect(harness.run(async (ctx: any) => await failingPass(ctx, threadId))).rejects.toThrow("the scheduler is down");
        await expect(stateOf(threadId)).resolves.toStrictEqual({ deleting: false, lapses: false, refuses: false });
    });

    it("leaves no stamp on a chat whose failed pass a caller swallows and commits, as a bulk delete does", async () => {
        const threadId = await invitedThread();

        await harness.run(async (ctx: any) => await failingPass(ctx, threadId).catch(() => undefined));
        await expect(stateOf(threadId)).resolves.toStrictEqual({ deleting: false, lapses: false, refuses: false });
    });

    it("keeps the claim of a delete that committed when another attempt at it fails", async () => {
        const threadId = await invitedThread();

        await harness.run(async (ctx: any) => await ctx.runMutation(deleteAllForThreadIdAsync, { limit: 1, threadId }));
        await expect(harness.run(async (ctx: any) => await failingPass(ctx, threadId))).rejects.toThrow("the scheduler is down");
        await expect(stateOf(threadId)).resolves.toStrictEqual({ deleting: true, lapses: true, refuses: true });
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
