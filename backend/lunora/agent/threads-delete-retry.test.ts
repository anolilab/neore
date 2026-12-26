/** The continuation of a chat deletion is retried without a cap: once the thread row is gone nothing else finds what it leaves. */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";
import { beginThreadDelete, deleteAllForThreadIdAsync, markThreadDeleting } from "./threads";
import { isThreadPurged } from "./grant-revision";
import { CLEANUP_RETRY } from "./thread-search-triggers";

// The registry is lazy: a function is registered only once its module has been evaluated.
const { loadAllFunctions } = await import("../_generated/functions");

await loadAllFunctions();

const OWNER = "owner-a";

describe("deleteAllForThreadIdAsync's scheduled continuation", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(() => {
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

    it("gives the claim back too when the pass fails after the chat's row went, since the row comes back with it", async () => {
        const threadId = await invitedThread(1);
        const purge = harness.run(async (ctx: any) => {
            // The row is gone by the time the pass revokes the chat's grants, its last job.
            const real = ctx.scheduler.runAfter.bind(ctx.scheduler);

            vi.spyOn(ctx.scheduler, "runAfter").mockImplementation(async (...args: unknown[]) => {
                if (String((args[1] as { __lunoraRef?: string }).__lunoraRef).includes("revokeThreadGrantsJob")) {
                    throw new Error("the scheduler is down");
                }

                return await real(...args);
            });
            await ctx.runMutation(deleteAllForThreadIdAsync, { threadId });
        });

        await expect(purge).rejects.toThrow("the scheduler is down");
        await expect(stateOf(threadId)).resolves.toStrictEqual({ deleting: false, lapses: false, refuses: false });
    });

    /** Runs the delete's jobs as the scheduler does, with the arguments they carry, until none is left. */
    const runDeleteJobs = async (): Promise<number> => {
        const seen = new Set<unknown>();

        for (let ran = 0; ran < 60; ran += 1) {
            const job = harness.scheduler.list().find((entry: any) => entry.functionPath === "agent_threads:deleteAllForThreadIdAsync" && !seen.has(entry.id));

            if (job === undefined) {
                return ran;
            }

            seen.add((job as any).id);
            await harness.run(async (ctx: any) => await ctx.runMutation(deleteAllForThreadIdAsync, (job as any).args));
        }

        throw new Error("the delete does not end");
    };

    const leftOf = async (threadId: string) =>
        await harness.run(async (ctx: any) => {
            const messages = await ctx.db.messages.findMany({ where: { threadId } });
            const streams = await ctx.db.streamingMessages.findMany({ where: { threadId } });
            const deltas = await ctx.db.streamDeltas.findMany({});

            return { deltas: deltas.page.length, messages: messages.page.length, streams: streams.page.length, thread: await ctx.db.get("threads", threadId) };
        });

    const withStreams = async (threadId: string): Promise<void> => {
        await harness.run(async (ctx: any) => {
            for (const [order, stateKind] of (["aborted", "finished", "finished"] as const).entries()) {
                const state = stateKind === "aborted" ? { kind: "aborted", reason: "stop" } : { endedAt: 1, kind: "finished" };
                const streamId = await ctx.db.insert("streamingMessages", { order: 9 - order, state, stateKind, stepOrder: 0, threadId, userId: OWNER });

                await ctx.db.insert("streamDeltas", { end: 1, parts: [{ text: "said", type: "text" }], start: 0, streamId });
            }
        });
    };

    it("finishes a chat whose messages went before its streams did, by the jobs it schedules", async () => {
        const threadId = await invitedThread(1);

        await withStreams(threadId);
        await harness.run(async (ctx: any) => await ctx.runMutation(deleteAllForThreadIdAsync, { threadId }));
        await expect(runDeleteJobs()).resolves.toBeGreaterThan(0);
        await expect(leftOf(threadId)).resolves.toStrictEqual({ deltas: 0, messages: 0, streams: 0, thread: null });
        // The grants and the pending invite go last, once everything else has.
        expect(harness.scheduler.list().map((job: any) => job.functionPath)).toContain("agent_sharing:revokeThreadGrantsJob");
    });

    it("finishes a delete begun inside another transaction, as the retention of archived chats begins it", async () => {
        const threadId = await invitedThread(1);

        await withStreams(threadId);
        await harness.run(async (ctx: any) => await beginThreadDelete(ctx, threadId as never));
        await runDeleteJobs();
        await expect(leftOf(threadId)).resolves.toStrictEqual({ deltas: 0, messages: 0, streams: 0, thread: null });
    });

    it("finishes a delete whose job an older version scheduled, with a null in place of its cursor", async () => {
        const threadId = await invitedThread(0);

        await withStreams(threadId);
        // As that version left it: the messages and the chat's row are gone, its streams are not.
        await harness.run(async (ctx: any) => await ctx.db.delete("threads", threadId));
        await harness.run(
            async (ctx: any) =>
                await ctx.runMutation(deleteAllForThreadIdAsync, { cursor: null, messagesDone: true, pinsDone: false, streamsDone: false, threadId }),
        );
        await runDeleteJobs();
        await expect(leftOf(threadId)).resolves.toStrictEqual({ deltas: 0, messages: 0, streams: 0, thread: null });
    });

    it("finds a message that was saved behind the page before", async () => {
        const threadId = await invitedThread(3);

        await harness.run(async (ctx: any) => await ctx.runMutation(deleteAllForThreadIdAsync, { limit: 2, threadId }));
        await harness.run(
            async (ctx: any) => await ctx.db.insert("messages", { order: 0, status: "failed", stepOrder: 0, threadId, tool: false, userId: OWNER }),
        );
        await runDeleteJobs();
        await expect(leftOf(threadId)).resolves.toMatchObject({ messages: 0, thread: null });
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
