/**
 * A fork's copy decides "already copied" by the SOURCE row, never by its place: imported consecutive replies can share one
 * (order, stepOrder), and a batch cut by `maxFileRefs` hands the rest of such a group to a later mutation.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import schema from "../schema";
import { cloneMessageBatch } from "./messages";

const OWNER = "owner-user";
const REPLIES = 4;

let harness: ReturnType<typeof lunoraTest>;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

describe("cloneMessageBatch with rows sharing one position", () => {
    it("copies every imported reply of one position once, in order, and counts only the rows it copied", async () => {
        expect.assertions(5);

        const { batches, texts } = await harness.run(async (ctx) => {
            const source = await ctx.db.insert("threads", { status: "active", title: "S", userId: OWNER });
            const target = await ctx.db.insert("threads", { status: "active", title: "T", userId: OWNER });

            await ctx.db.insert("messages", {
                message: { content: "prompt", role: "user" },
                order: 0,
                status: "success",
                stepOrder: 0,
                threadId: source,
                tool: false,
                userId: OWNER,
            });

            // Consecutive replies of an import, all at (1, 0), each with one file so a one-file cap puts every one in its own mutation.
            for (let reply = 0; reply < REPLIES; reply += 1) {
                const fileId = await ctx.db.insert("chatFiles", {
                    extractedText: "x",
                    extractionStatus: "completed",
                    filename: `f${reply}.txt`,
                    hash: `shared-${reply}`,
                    lastTouchedAt: 1,
                    mediaType: "text/plain",
                    refcount: 1,
                    storageId: `storage-shared-${reply}`,
                });

                await ctx.db.insert("messages", {
                    fileIds: [fileId],
                    message: { content: `reply ${reply}`, role: "assistant" },
                    order: 1,
                    status: "success",
                    stepOrder: 0,
                    threadId: source,
                    tool: false,
                    userId: OWNER,
                });
            }

            const sizes: number[] = [];
            let first = await ctx.runMutation(cloneMessageBatch, {
                maxFileRefs: 1,
                paginationOpts: { cursor: null, numItems: 10 },
                sourceThreadId: source,
                statuses: ["success"],
                targetThreadId: target,
            });

            sizes.push(first.numCopied);

            let pending = first.remainingIds ?? [];

            while (pending.length > 0) {
                first = await ctx.runMutation(cloneMessageBatch, {
                    maxFileRefs: 1,
                    paginationOpts: { cursor: null, numItems: pending.length },
                    pathMessageIds: pending,
                    sourceThreadId: source,
                    statuses: ["success"],
                    targetThreadId: target,
                });
                sizes.push(first.numCopied);
                pending = first.remainingIds ?? [];
            }

            const rows = await ctx.db
                .query("messages")
                .withIndex("by_threadId_order_stepOrder", (q) => q.eq("threadId", target))
                .collect();

            return { batches: sizes, texts: rows.map((row) => (row.message as { content: string }).content) };
        });

        // The cap cut the group of replies across several mutations (the file-less prompt rides with the last reply).
        expect(batches.length).toBeGreaterThan(1);
        expect(batches.reduce((sum, count) => sum + count, 0)).toBe(REPLIES + 1);
        expect(texts).toHaveLength(REPLIES + 1);
        expect(texts[0]).toBe("prompt");
        // Rows of one shared position read by (_creationTime, _id), which a copy gets afresh, so their order among themselves is not
        // pinned: every reply must be there exactly once, after the prompt that opens the thread.
        expect(texts.slice(1).toSorted((a, b) => a.localeCompare(b))).toStrictEqual(Array.from({ length: REPLIES }, (_, reply) => `reply ${reply}`));
    });

    it("skips a source row that is already copied and does not count it", async () => {
        expect.assertions(3);

        const { again, first, rows } = await harness.run(async (ctx) => {
            const source = await ctx.db.insert("threads", { status: "active", title: "S", userId: OWNER });
            const target = await ctx.db.insert("threads", { status: "active", title: "T", userId: OWNER });

            for (let reply = 0; reply < 2; reply += 1) {
                await ctx.db.insert("messages", {
                    message: { content: `reply ${reply}`, role: "assistant" },
                    order: 1,
                    status: "success",
                    stepOrder: 0,
                    threadId: source,
                    tool: false,
                    userId: OWNER,
                });
            }

            const args = { paginationOpts: { cursor: null, numItems: 10 }, sourceThreadId: source, statuses: ["success" as const], targetThreadId: target };
            const firstRun = await ctx.runMutation(cloneMessageBatch, args);
            const secondRun = await ctx.runMutation(cloneMessageBatch, args);

            const all = await ctx.db.query("messages").collect();

            return { again: secondRun.numCopied, first: firstRun.numCopied, rows: all.length };
        });

        expect(first).toBe(2);
        expect(again).toBe(0);
        // Two source rows and their two copies: the second run added nothing.
        expect(rows).toBe(4);
    });
});
