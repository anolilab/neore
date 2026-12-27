/**
 * A tool-approval continuation inside a branch that is NOT the newest in
 * storage order, driven against the real schema: the approval must still count
 * as pending, and the resumed reply must append to the branch it paused in
 * without colliding on `(order, stepOrder)` with the sibling branch.
 */
import { lunoraTest } from "@lunora/testing";
import type { StatementSync } from "node:sqlite";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";

import { findPendingApprovalOnLatestTurn } from "../chat/lib/tool-approval-claim";
import schema from "../schema";
import type { BranchTree } from "./branch-tree";
import { FORK_READ_BYTES, resolveLeafRowBounded, ROW_MAX_BYTES, rowAfter, rowsBefore, walkPath } from "./branch-rows";
import { BRANCH_ROOT, buildBranchTree, compareBranchRows, continuationOrder, forkEnd, resolveActivePath } from "./branch-tree";
import { forkEndByPaging } from "./fork-end-paged";
import { settledMessageIdByPaging } from "./settled-scan-paged";
import { editAssistantReplyHandler, forkPathSlice, lastSettledMessageId, listActivePathPage, resolveForkEnd, saveEditedSiblingHandler } from "./branches";
import { addMessagesHandler, cloneMessageBatch, cloneThread, getMaxMessage } from "./messages";
import { FORK_COPY_MAX_FILE_REFS, FORK_PATH_SLICE_MAX } from "./shared";

const { registry } = vi.hoisted(() => {
    return { registry: new Map<string, unknown>() };
});

// `cloneThread` reaches the path query and the batch mutation through `internal`.
vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

type Harness = ReturnType<typeof lunoraTest>;

const OWNER = "owner-user";
const TOO_LONG = /too long/;
const APPROVAL_ID = "approval-1";

let harness: Harness;
let threadId: string;
const ids: Record<string, string> = {};

const insertRow = async (name: string, order: number, stepOrder: number, message: unknown, extra: Record<string, unknown> = {}) => {
    ids[name] = await harness.run(
        async (ctx: any) => await ctx.db.insert("messages", { message, order, status: "success", stepOrder, threadId, tool: false, userId: OWNER, ...extra }),
    );
};

const addMessages = async (args: Record<string, unknown>) =>
    await harness.run(async (ctx: any) => await addMessagesHandler(ctx, { threadId: threadId as never, userId: OWNER, ...args } as never));

const allRows = async (): Promise<{ _id: string; order: number; parentMessageId?: string; stepOrder: number }[]> =>
    await harness.run(async (ctx: any) => await ctx.db.query("messages").collect());

const assistantText = (text: string) => {
    return { content: [{ text, type: "text" }], role: "assistant" };
};

/** Sibling info from the whole-thread tree, as the oracle the walk must match. */
const branchInfo = (tree: BranchTree, id: string) => {
    const parent = tree.parentOf(id);
    const siblingIds = parent === undefined ? [] : [...tree.childrenOf(parent)];

    return siblingIds.length < 2 ? undefined : { count: siblingIds.length, index: siblingIds.indexOf(id), siblingIds };
};

beforeAll(async () => {
    registerModule(registry, "agent_branches", await import("./branches"));
    registerModule(registry, "agent_messages", await import("./messages"));
});

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    threadId = await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "T", userId: OWNER }));

    // u1 → { aOld (paused on an approval), aNew → u2 → a2 }. aNew was a
    // regenerate, and the conversation carried on from it; the user then
    // switched back to aOld, whose request is still open.
    await insertRow("u1", 0, 0, { content: "delete my file", role: "user" });
    await insertRow(
        "aOld",
        0,
        1,
        {
            content: [
                { input: {}, toolCallId: "call-1", toolName: "mcp_Files__delete", type: "tool-call" },
                { approvalId: APPROVAL_ID, toolCallId: "call-1", type: "tool-approval-request" },
            ],
            role: "assistant",
        },
        { tool: true },
    );
    await insertRow("aNew", 0, 2, assistantText("done differently"), { parentMessageId: ids.u1 });
    await insertRow("u2", 1, 0, { content: "thanks", role: "user" });
    await insertRow("a2", 1, 1, assistantText("you're welcome"));
    await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { activeLeafMessageId: ids.aOld }));
});

afterEach(() => {
    harness.close();
});

/** Every row a fork at `target` copies, top first, from the whole thread resolved at once: what the paged fork readers must agree with. */
const forkContextIds = async (ctx: any, target: { index?: number; messageId?: string; threadId: string }): Promise<string[]> => {
    const thread = await ctx.db.get("threads", target.threadId);
    const rows: any[] = await ctx.db
        .query("messages")
        .withIndex("by_threadId_order_stepOrder", (q: any) => q.eq("threadId", target.threadId))
        .collect();
    const byRowId = new Map(rows.map((row) => [row._id as string, row]));
    const path = thread.activeLeafMessageId ? resolveActivePath(buildBranchTree(rows), thread.activeLeafMessageId).map((id) => byRowId.get(id)) : rows;
    const pathRows = path.map((row) => {
        return { _id: row._id as string, order: row.order, role: row.message?.role };
    });
    const wanted = target.messageId === undefined ? { index: target.index ?? -1 } : { messageId: target.messageId };
    const end = forkEnd(pathRows, target.messageId === undefined && target.index === undefined ? undefined : wanted);

    return end ? pathRows.slice(0, pathRows.findIndex((row) => row._id === end.endId) + 1).map((row) => row._id) : [];
};

describe("inserting into an earlier turn", () => {
    it("does not re-parent the turn that followed it (regenerate in a legacy thread)", async () => {
        // A thread written before branching: u1 → a1 → u2 → a2, no parent ids.
        await harness.run(async (ctx: any) => {
            const existing = await ctx.db.query("messages").collect();

            for (const row of existing) {
                await ctx.db.delete("messages", row._id);
            }
        });
        await insertRow("u1", 0, 0, { content: "hi", role: "user" });
        await insertRow("a1", 0, 1, assistantText("hello"));
        await insertRow("u2", 1, 0, { content: "more", role: "user" });
        await insertRow("a2", 1, 1, assistantText("sure"));

        // Regenerate a1: the new reply's pending row lands at the end of order 0.
        const saved = await addMessages({
            failPendingSteps: true,
            messages: [{ message: { content: [], role: "assistant" }, status: "pending" }],
            promptMessageId: ids.u1,
        });
        const tree = buildBranchTree(await allRows());

        expect(resolveActivePath(tree, ids.a2)).toStrictEqual([ids.u1, ids.a1, ids.u2, ids.a2]);
        expect(resolveActivePath(tree, ids.u1)).toStrictEqual([ids.u1, saved.messages[0]?._id]);
    });
});

describe("tool approval inside an older branch", () => {
    it("still counts the request as pending on the active path", async () => {
        const pending = await harness.run(async (ctx: any) => await findPendingApprovalOnLatestTurn(ctx, threadId as never, APPROVAL_ID));

        expect(pending).toStrictEqual({ toolName: "mcp_Files__delete" });
    });

    it("appends the tool result and the continuation to the paused branch without collisions", async () => {
        const toolResult = await addMessages({
            messages: [
                {
                    message: {
                        content: [
                            { approvalId: APPROVAL_ID, approved: true, type: "tool-approval-response" },
                            { output: { type: "text", value: "deleted" }, toolCallId: "call-1", toolName: "mcp_Files__delete", type: "tool-result" },
                        ],
                        role: "tool",
                    },
                },
            ],
            promptMessageId: ids.aOld,
        });
        const toolResultId = toolResult.messages[0]?._id as string;

        // What `start.ts` computes for `forceNewOrder`; `order + 1` would be u2's.
        const lastRow = await harness.run(async (ctx: any) => await getMaxMessage(ctx, threadId as never));
        const order = continuationOrder(0, lastRow?.order);

        expect(order).toBe(2);

        // Two step saves into the same continuation, as the agent loop does.
        await addMessages({ messages: [{ message: assistantText("step 1") }], overrideOrder: order, parentMessageId: toolResultId });
        await addMessages({ messages: [{ message: assistantText("step 2") }], overrideOrder: order, parentMessageId: toolResultId });

        const rows = await allRows();
        const slots = rows.map((row) => `${String(row.order)}:${String(row.stepOrder)}`);

        expect(new Set(slots).size).toBe(slots.length);

        const tree = buildBranchTree(rows);
        const path = resolveActivePath(tree, ids.aOld);

        expect(path.slice(0, 3)).toStrictEqual([ids.u1, ids.aOld, toolResultId]);
        expect(path).toHaveLength(5);
        expect(path).not.toContain(ids.aNew);
        expect(path).not.toContain(ids.u2);
        // The other branch is untouched.
        expect(resolveActivePath(tree, ids.aNew)).toStrictEqual([ids.u1, ids.aNew, ids.u2, ids.a2]);
    });
});

describe("forking a branched thread", () => {
    // The displayed path is u1 → aNew → u2 → a2; aOld is an off-path sibling
    // that a raw row index counts and the UI does not show.
    const forkEndOf = async (target: { index?: number; messageId?: string }) =>
        await harness.run(async (ctx: any) => {
            await ctx.db.patch("threads", threadId, { activeLeafMessageId: ids.a2 });
            const end = await ctx.runQuery(resolveForkEnd, { ...target, threadId });

            return end?.endId;
        });

    /** Forks like `branchThread` does, and returns the copy's rows beside the parent context recorded for it. */
    const forkAndRead = async (target: { index?: number; messageId?: string }) =>
        await harness.run(async (ctx: any) => {
            await ctx.db.patch("threads", threadId, { activeLeafMessageId: ids.a2 });
            const copy = await ctx.db.insert("threads", { status: "active", title: "Fork", userId: OWNER });
            const end = await ctx.runQuery(resolveForkEnd, { ...target, threadId });

            await ctx.runMutation(cloneMessageBatch, {
                paginationOpts: { cursor: null, numItems: 100 },
                sourceThreadId: threadId,
                statuses: ["success"],
                targetThreadId: copy,
                upToAndIncludingMessageId: end.endId,
            });

            const rows = await ctx.db
                .query("messages")
                .withIndex("by_threadId_order_stepOrder", (q: any) => q.eq("threadId", copy))
                .collect();
            // The parent's side of the fork, from the recorded `branchPoint`.
            const contextIds: string[] = await forkContextIds(ctx, { index: end.index, threadId });
            const context = await Promise.all(
                contextIds.map(async (id) => {
                    const row = await ctx.db.get("messages", id);

                    return row.message;
                }),
            );

            return { branchPoint: end.index, context, copied: rows.map((row: any) => row.message) };
        });

    it("forks at the message the user clicked", async () => {
        await expect(forkEndOf({ messageId: ids.a2 as string })).resolves.toBe(ids.a2);
        await expect(forkEndOf({ messageId: ids.aNew as string })).resolves.toBe(ids.aNew);
    });

    it("resolves a legacy index along the displayed path", async () => {
        // Index 3 of the raw rows is u2; on screen it is a2.
        await expect(forkEndOf({ index: 3 })).resolves.toBe(ids.a2);
        await expect(forkEndOf({ index: 1 })).resolves.toBe(ids.aNew);
    });

    it("cuts the parent context exactly where the fork copied", async () => {
        const fork = await forkAndRead({ index: 2 });

        expect(fork.branchPoint).toBe(2);
        expect(fork.copied).toHaveLength(3);
        expect(fork.context).toStrictEqual(fork.copied);
    });

    it("forks the whole displayed path for a thread-level branch", async () => {
        const fork = await forkAndRead({});

        // u1, aNew, u2, a2 — never the off-path aOld.
        expect(fork.branchPoint).toBe(3);
        expect(fork.copied).toHaveLength(4);
        expect(fork.context).toStrictEqual(fork.copied);
    });

    it("refuses a sibling that is not on the displayed path", async () => {
        await expect(forkEndOf({ messageId: ids.aOld as string })).resolves.toBeUndefined();
    });
});

describe("rows that share an order and a stepOrder", () => {
    // A chat import gives consecutive assistant replies the same position. Every read must keep each one: a page boundary that falls
    // inside the group, a fork at any message, and the leaf found from the top.
    const textOf = (row: any): string => (typeof row.message.content === "string" ? row.message.content : row.message.content[0].text);

    /** The thread's rows in the order the storage index reads them: the oracle every walk below must agree with. */
    const indexRows = async (): Promise<any[]> =>
        await harness.run(async (ctx: any) =>
            ctx.db
                .query("messages")
                .withIndex("by_threadId_order_stepOrder", (q: any) => q.eq("threadId", threadId))
                .collect(),
        );

    const pathOf = (rows: any[]) =>
        rows.map((row) => {
            return { _id: row._id as string, order: row.order, role: row.message?.role as string | undefined };
        });

    type Case = { branched: boolean; sameInstant: boolean };

    // u0, five replies sharing (0, 1), u1, three replies sharing (1, 1). With `sameInstant` every row gets one `_creationTime`, so only
    // the id breaks the tie; without it each row is a millisecond apart, so the creation time does.
    const seedTied = async ({ branched, sameInstant }: Case) => {
        threadId = await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "Imported", userId: OWNER }));
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(1_800_000_000_000);

        try {
            const put = async (name: string, order: number, stepOrder: number, message: unknown) => {
                await insertRow(name, order, stepOrder, message);

                if (!sameInstant) {
                    vi.setSystemTime(Date.now() + 1);
                }
            };

            await put("u0", 0, 0, { content: "first question", role: "user" });

            for (let index = 0; index < 5; index += 1) {
                await put(`r${index}`, 0, 1, assistantText(`reply ${index}`));
            }

            await put("u1", 1, 0, { content: "second question", role: "user" });

            for (let index = 0; index < 3; index += 1) {
                await put(`s${index}`, 1, 1, assistantText(`second reply ${index}`));
            }
        } finally {
            vi.useRealTimers();
        }

        const rows = await indexRows();

        if (sameInstant) {
            expect(new Set(rows.map((row) => row._creationTime)).size).toBe(1);
        }

        if (branched) {
            await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { activeLeafMessageId: rows.at(-1)._id }));
        }

        return rows;
    };

    const cases: Case[] = [
        { branched: false, sameInstant: true },
        { branched: false, sameInstant: false },
        { branched: true, sameInstant: true },
        { branched: true, sameInstant: false },
    ];
    const label = ({ branched, sameInstant }: Case) =>
        `${branched ? "branched" : "linear"} thread, ${sameInstant ? "one creation time" : "distinct creation times"}`;

    it.each(cases)("pages every row in both directions across a boundary inside the group: $branched $sameInstant", async (shape) => {
        const rows = await seedTied(shape);
        const ascending = rows.map((row) => row._id);

        // Backwards from the newest row, two rows a page.
        const backwards: string[] = [];
        let current = rows.at(-1);

        for (;;) {
            const page: any[] = await harness.run(async (ctx: any) => await rowsBefore(ctx, threadId as never, current, 2));

            if (page.length === 0) {
                break;
            }

            backwards.push(...page.map((row) => row._id));
            current = page.at(-1);
        }

        expect(backwards).toStrictEqual(ascending.slice(0, -1).toReversed());

        // Forwards from the top, a row at a time.
        const forwards: string[] = [];
        let after: any = await harness.run(async (ctx: any) => await rowAfter(ctx, threadId as never, null));

        while (after) {
            forwards.push(after._id);
            const from = after;

            after = await harness.run(async (ctx: any) => await rowAfter(ctx, threadId as never, from));
        }

        expect(forwards, label(shape)).toStrictEqual(ascending);
    });

    it("walks rows that tie on order, stepOrder and creation time by their id: newest id first going back, oldest first going forward", async () => {
        const rows = await seedTied({ branched: false, sameInstant: true });
        const group = rows.filter((row) => row.order === 0 && row.stepOrder === 1).map((row) => row._id as string);

        expect(group).toHaveLength(5);

        // The index reads the group in id order, so the explicit tie-break must agree with it in both directions.
        expect(group).toStrictEqual(group.toSorted((a, b) => a.localeCompare(b)));

        const before: any[] = await harness.run(async (ctx: any) => await rowsBefore(ctx, threadId as never, rows[6], 10));

        expect(before.map((row) => row._id)).toStrictEqual([...group.toReversed(), rows[0]._id]);

        const forwards: string[] = [];
        let after: any = rows[0];

        for (let step = 0; step < group.length; step += 1) {
            after = await harness.run(async (ctx: any) => await rowAfter(ctx, threadId as never, after));
            forwards.push(after._id);
        }

        expect(forwards).toStrictEqual(group);
    });

    it.each(cases)(
        "resolves a fork at every message and every index as the whole path does, paging two rows at a time: $branched $sameInstant",
        async (shape) => {
            const rows = await seedTied(shape);
            const path = pathOf(rows);
            const resolve = async (target: Record<string, unknown>) =>
                await harness.run(async (ctx: any) => await ctx.runQuery(resolveForkEnd, { ...target, maxPages: 100, pageSize: 2, threadId }));

            expect(await resolve({})).toStrictEqual(forkEnd(path) ?? null);

            // 4 displayed messages: u0, the five replies as one, u1, the three replies as one.
            for (let index = 0; index < 4; index += 1) {
                expect(await resolve({ index }), `index ${index}`).toStrictEqual(forkEnd(path, { index }) ?? null);
            }

            for (const row of rows) {
                // Every reply of the group is on the path, so none resolves as "off the path".
                expect(await resolve({ messageId: row._id }), textOf(row)).toStrictEqual(forkEnd(path, { messageId: row._id }) ?? null);
                expect(forkEnd(path, { messageId: row._id })).toBeDefined();
            }
        },
    );

    it.each(cases)("copies the prefix a fork at each message ends on, and the parent context cuts at the same row: $branched $sameInstant", async (shape) => {
        const rows = await seedTied(shape);
        const path = pathOf(rows);

        for (const index of [0, 1, 2, 3]) {
            const end = forkEnd(path, { index });
            const endAt = rows.findIndex((row) => row._id === end?.endId);
            const expected = rows.slice(0, endAt + 1).map((row) => textOf(row));
            const copy = await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "Fork", userId: OWNER }));
            const resolved: any = await harness.run(async (ctx: any) => await ctx.runQuery(resolveForkEnd, { index, threadId }));

            expect(resolved).toStrictEqual(end);

            await harness.run(async (ctx: any) => {
                await ctx.runMutation(cloneMessageBatch, {
                    paginationOpts: { cursor: null, numItems: 100 },
                    sourceThreadId: threadId,
                    statuses: ["success"],
                    targetThreadId: copy,
                    upToAndIncludingMessageId: resolved.endId,
                });
            });

            const copiedRows: any[] = await harness.run(async (ctx: any) =>
                ctx.db
                    .query("messages")
                    .withIndex("by_threadId_order_stepOrder", (q: any) => q.eq("threadId", copy))
                    .collect(),
            );
            const copied = copiedRows.map((row) => textOf(row));
            const context: string[] = await harness.run(async (ctx: any) => await forkContextIds(ctx, { index, threadId }));

            // The copy is the same rows; their order among identical positions is the new rows' own tie-break.
            expect(
                copied.toSorted((a, b) => a.localeCompare(b)),
                `index ${index}`,
            ).toStrictEqual(expected.toSorted((a, b) => a.localeCompare(b)));
            expect(context.at(-1)).toBe(resolved.endId);
            expect(context).toHaveLength(expected.length);
        }
    });

    it.each(cases.filter((shape) => shape.branched))(
        "finds the leaf from the top through the group when the stored leaf is gone: $branched $sameInstant",
        async (shape) => {
            const rows = await seedTied(shape);
            const gone = await harness.run(async (ctx: any) => {
                const id = await ctx.db.insert("messages", {
                    message: assistantText("deleted"),
                    order: 9,
                    status: "success",
                    stepOrder: 0,
                    threadId,
                    tool: false,
                    userId: OWNER,
                });

                await ctx.db.delete("messages", id);
                await ctx.db.patch("threads", threadId, { activeLeafMessageId: id });

                return id as string;
            });
            // The harness is one database for every thread: the tree is built from this thread's rows alone.
            const oracle = resolveActivePath(buildBranchTree(await indexRows()), gone);
            const leaf: any = await harness.run(async (ctx: any) => await resolveLeafRowBounded(ctx, threadId as never, gone));

            expect(oracle).toStrictEqual(rows.map((row) => row._id));
            expect(leaf._id).toBe(rows.at(-1)._id);
        },
    );
});

describe("copying a branched thread with many inactive branches", () => {
    const INACTIVE = 150;

    /** Rows past the displayed path, each a sibling reply to u1: a copy must never read them to learn which rows it copies. */
    const addInactiveBranches = async () => {
        await harness.run(async (ctx: any) => {
            await ctx.db.patch("messages", ids.u2, { parentMessageId: ids.aNew });
            await ctx.db.patch("threads", threadId, { activeLeafMessageId: ids.a2 });

            for (let index = 0; index < INACTIVE; index += 1) {
                await ctx.db.insert("messages", {
                    message: assistantText(`abandoned ${index}`),
                    order: 2,
                    parentMessageId: ids.u1,
                    status: "success",
                    stepOrder: index,
                    threadId,
                    tool: false,
                    userId: OWNER,
                });
            }
        });
    };

    /**
     * Runs `work` and counts the `messages` rows the database handed back meanwhile (statement results, so a full `collect()` shows):
     * `read` in all, `largest` in the one statement that handed back the most.
     */
    const countingMessageRows = async <T>(work: () => Promise<T>): Promise<{ largest: number; read: number; result: T }> => {
        let read = 0;
        let largest = 0;
        const { prepare } = DatabaseSync.prototype;
        const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function countingPrepare(this: DatabaseSync, sql: string) {
            const statement = prepare.call(this, sql);

            if (!sql.includes('FROM "messages"')) {
                return statement;
            }

            const { all } = statement;

            statement.all = function countingAll(this: StatementSync, ...parameters: never[]) {
                const found = (all as (...args: unknown[]) => unknown[]).apply(this, parameters);

                read += found.length;
                largest = Math.max(largest, found.length);

                return found;
            } as unknown as typeof statement.all;

            return statement;
        });

        try {
            const result = await work();

            return { largest, read, result };
        } finally {
            spy.mockRestore();
        }
    };

    const newThread = async () => await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "Copy", userId: OWNER }));

    const copiedTexts = async (target: string) =>
        await harness.run(async (ctx: any) => {
            const rows = await ctx.db
                .query("messages")
                .withIndex("by_threadId_order_stepOrder", (q: any) => q.eq("threadId", target))
                .collect();

            return rows.map((row: any) => {
                return { order: row.order, text: typeof row.message.content === "string" ? row.message.content : row.message.content[0].text };
            });
        });

    it("copies the displayed path only, in the same order, through the whole-copy action", async () => {
        await addInactiveBranches();

        const target = await newThread();
        const copied = await harness.action(
            async (ctx: any) => await ctx.runAction(cloneThread, { batchSize: 2, sourceThreadId: threadId, statuses: ["success"], targetThreadId: target }),
        );

        expect(copied).toBe(4);
        expect(await copiedTexts(target)).toStrictEqual([
            { order: 0, text: "delete my file" },
            { order: 0, text: "done differently" },
            { order: 1, text: "thanks" },
            { order: 1, text: "you're welcome" },
        ]);
    });

    it("copies exactly `limit` rows of a branched source when the limit is smaller than the batch", async () => {
        await addInactiveBranches();

        const target = await newThread();
        const copied = await harness.action(
            async (ctx: any) =>
                await ctx.runAction(cloneThread, { batchSize: 10, limit: 3, sourceThreadId: threadId, statuses: ["success"], targetThreadId: target }),
        );

        expect(copied).toBe(3);
        // The path is copied newest first, so what the limit leaves out is its oldest row.
        expect(await copiedTexts(target)).toStrictEqual([
            { order: 0, text: "done differently" },
            { order: 1, text: "thanks" },
            { order: 1, text: "you're welcome" },
        ]);

        // A limit that cuts the second slice copies the rows after the first, with none skipped between them.
        const second = await newThread();
        const copiedInSlices = await harness.action(
            async (ctx: any) =>
                await ctx.runAction(cloneThread, { batchSize: 2, limit: 3, sourceThreadId: threadId, statuses: ["success"], targetThreadId: second }),
        );

        expect(copiedInSlices).toBe(3);
        expect(await copiedTexts(second)).toStrictEqual(await copiedTexts(target));
    });

    it("resolves the path in pages, and a batch handed its slice reads that slice and none of the inactive rows", async () => {
        await addInactiveBranches();

        const first: any = await harness.run(async (ctx: any) => await ctx.runQuery(forkPathSlice, { limit: 3, threadId }));

        expect(first.branched).toBe(true);
        expect(first.ids).toStrictEqual([ids.a2, ids.u2, ids.aNew]);
        expect(first.next).toBe(ids.u1);

        const rest: any = await harness.run(async (ctx: any) => await ctx.runQuery(forkPathSlice, { fromMessageId: first.next, limit: 3, threadId }));

        expect(rest).toStrictEqual({ branched: true, ids: [ids.u1], next: null });

        const target = await newThread();
        const { read } = await countingMessageRows(
            async () =>
                await harness.run(
                    async (ctx: any) =>
                        await ctx.runMutation(cloneMessageBatch, {
                            paginationOpts: { cursor: null, numItems: 3 },
                            pathMessageIds: first.ids,
                            sourceThreadId: threadId,
                            statuses: ["success"],
                            targetThreadId: target,
                        }),
                ),
        );

        expect(await copiedTexts(target)).toStrictEqual([
            { order: 0, text: "done differently" },
            { order: 1, text: "thanks" },
            { order: 1, text: "you're welcome" },
        ]);
        // Exactly the slice, read by id: the target chat is empty, so the copy's own duplicate check finds nothing, and none of the 150 abandoned rows is read.
        expect(read).toBe(first.ids.length);
    });

    it("sees every row of the thread to a full read, which is the cost a batch must not pay", async () => {
        await addInactiveBranches();

        const { read } = await countingMessageRows(
            async () =>
                await harness.run(
                    async (ctx: any) =>
                        await ctx.db
                            .query("messages")
                            .withIndex("by_threadId_order_stepOrder", (q: any) => q.eq("threadId", threadId))
                            .collect(),
                ),
        );

        // Calibration of the counter used below.
        expect(read).toBeGreaterThanOrEqual(INACTIVE);
    });

    describe("a stored leaf that exists, with many sibling replies below it", () => {
        /** Leaves the stored leaf at u1, under which sit `INACTIVE` sibling replies and then a chain of five rows sharing one position. */
        const leafAboveSiblings = async () => {
            await addInactiveBranches();

            return await harness.run(async (ctx: any) => {
                await ctx.db.patch("threads", threadId, { activeLeafMessageId: ids.u1 });

                const tailIds: string[] = [];

                for (let index = 0; index < 5; index += 1) {
                    const id = await ctx.db.insert("messages", {
                        message: assistantText(`tail ${index}`),
                        order: 3,
                        status: "success",
                        stepOrder: 0,
                        threadId,
                        tool: false,
                        userId: OWNER,
                    });

                    tailIds.push(id);
                }

                return tailIds;
            });
        };

        it("finds the last row of the latest chain, reading a few rows a step instead of every sibling", async () => {
            const tailIds = await leafAboveSiblings();
            // The five rows share one position up to `_creationTime`, which the harness can stamp alike, and then the random id decides which
            // one ends the chain: the expected leaf is the last by the storage position, not the last inserted.
            const lastByPosition: any = await harness.run(async (ctx: any) => {
                const rows = await Promise.all(tailIds.map(async (id) => await ctx.db.get("messages", id)));

                return rows.toSorted(compareBranchRows).at(-1);
            });

            const bounded = await countingMessageRows(
                async () => await harness.run(async (ctx: any) => await resolveLeafRowBounded(ctx, threadId as never, ids.u1 as string)),
            );

            expect((bounded.result as any)._id).toBe(lastByPosition._id);
            expect((bounded.result as any).message.content[0].text).toBe(lastByPosition.message.content[0].text);
            // At most the four explicit-child candidates the step looks at, and the page's one lookahead row.
            expect(bounded.largest).toBeLessThanOrEqual(5);
            expect(bounded.read).toBeLessThan(INACTIVE / 5);
        });

        it("throws the typed error past the step ceiling, as the walk from the top does", async () => {
            await leafAboveSiblings();

            await expect(harness.run(async (ctx: any) => await resolveLeafRowBounded(ctx, threadId as never, ids.u1 as string, 3))).rejects.toThrow(TOO_LONG);
            // Exactly as many steps as the descent takes is allowed.
            await expect(harness.run(async (ctx: any) => await resolveLeafRowBounded(ctx, threadId as never, ids.u1 as string, 6))).resolves.toBeDefined();
        });
    });

    it("still places a cursor page of a branched thread on the displayed path, with no slice handed", async () => {
        await addInactiveBranches();

        const target = await newThread();
        const result: any = await harness.run(
            async (ctx: any) =>
                await ctx.runMutation(cloneMessageBatch, {
                    paginationOpts: { cursor: null, numItems: 2 },
                    sourceThreadId: threadId,
                    statuses: ["success"],
                    targetThreadId: target,
                }),
        );

        expect(result.numCopied).toBe(2);
        // The newest two rows by storage order are inactive siblings, so nothing of this page is on the path.
        expect(await copiedTexts(target)).toStrictEqual([]);
    });

    describe("a long chat whose stored leaf is gone", () => {
        const INACTIVE_TURNS = 80;
        const ACTIVE_TURNS = 130;

        /** The displayed path of `longChat`, top first, as the rows were written. */
        type PathRow = { id: string; order: number; text: string };

        /**
         * Replaces the thread with a chat that has a long abandoned side and a long displayed one. The abandoned first prompt comes first
         * with `INACTIVE_TURNS` turns; the edited first prompt (a top-level sibling, so the LATEST top-level child) follows with
         * `ACTIVE_TURNS` turns, which is the displayed path; and the abandoned side then gets one more reply, so the newest row of the
         * thread is NOT where the displayed path ends. The stored leaf is a deleted row.
         */
        const longChat = async (): Promise<{ deletedLeafId: string; path: PathRow[] }> => {
            await harness.run(async (ctx: any) => {
                const existing = await ctx.db.query("messages").collect();

                for (const row of existing) {
                    await ctx.db.delete("messages", row._id);
                }
            });

            const put = async (text: string, role: "assistant" | "user", order: number, stepOrder: number, parentMessageId?: string): Promise<string> =>
                await harness.run(
                    async (ctx: any) =>
                        await ctx.db.insert("messages", {
                            message: role === "user" ? { content: text, role } : assistantText(text),
                            order,
                            ...(parentMessageId !== undefined && { parentMessageId }),
                            status: "success",
                            stepOrder,
                            threadId,
                            tool: false,
                            userId: OWNER,
                        }),
                );
            let lastAbandoned = "";

            for (let turn = 0; turn < INACTIVE_TURNS; turn += 1) {
                await put(`old question ${turn}`, "user", turn, 0);
                lastAbandoned = await put(`old answer ${turn}`, "assistant", turn, 1);
            }

            const path: PathRow[] = [];
            const keep = async (text: string, role: "assistant" | "user", order: number, stepOrder: number, parentMessageId?: string) => {
                path.push({ id: await put(text, role, order, stepOrder, parentMessageId), order, text });
            };

            await keep("edited question", "user", INACTIVE_TURNS, 0, BRANCH_ROOT);
            await keep("edited answer", "assistant", INACTIVE_TURNS, 1);

            for (let turn = 1; turn < ACTIVE_TURNS; turn += 1) {
                await keep(`question ${turn}`, "user", INACTIVE_TURNS + turn, 0);
                await keep(`answer ${turn}`, "assistant", INACTIVE_TURNS + turn, 1);
            }

            // Newest row of the thread, hanging under the abandoned side.
            await put("late reply on the abandoned side", "assistant", INACTIVE_TURNS + ACTIVE_TURNS, 0, lastAbandoned);

            const deletedLeafId = await put("deleted", "assistant", INACTIVE_TURNS + ACTIVE_TURNS + 1, 0);

            await harness.run(async (ctx: any) => {
                await ctx.db.delete("messages", deletedLeafId);
                await ctx.db.patch("threads", threadId, { activeLeafMessageId: deletedLeafId });
            });

            return { deletedLeafId, path };
        };

        it("builds the shape the tests below rely on: the displayed path is the one whole-thread resolution finds, not the newest row's", async () => {
            const { deletedLeafId, path } = await longChat();
            const rows = await allRows();
            const oracle = resolveActivePath(buildBranchTree(rows), deletedLeafId);

            expect(oracle).toStrictEqual(path.map((row) => row.id));
            expect(rows.length).toBeGreaterThan(path.length + INACTIVE_TURNS * 2);
        });

        it("finds the path from the top in bounded reads, never loading the thread with its abandoned side", async () => {
            const { path } = await longChat();
            const everyRow = await allRows();
            const total = everyRow.length;
            const { largest, result } = await countingMessageRows(
                async () => await harness.run(async (ctx: any) => await ctx.runQuery(forkPathSlice, { limit: FORK_PATH_SLICE_MAX, threadId })),
            );

            expect(result.branched).toBe(true);
            // Newest first: the displayed path's last rows, whatever the abandoned side holds.
            expect(result.ids).toStrictEqual(
                path
                    .slice(-FORK_PATH_SLICE_MAX)
                    .toReversed()
                    .map((row) => row.id),
            );
            expect(result.next).toBe(path.at(-FORK_PATH_SLICE_MAX - 1)?.id);
            // A whole-thread read hands back `total` rows in one statement; the descent and the walk never take more than a page.
            expect(total).toBeGreaterThan(400);
            expect(largest).toBeLessThanOrEqual(FORK_PATH_SLICE_MAX);
        });

        it("fails with a typed error when the path is longer than the descent allows, rather than loading the thread", async () => {
            await longChat();

            await expect(harness.run(async (ctx: any) => await ctx.runQuery(forkPathSlice, { limit: 10, maxLeafSteps: 20, threadId }))).rejects.toThrow(
                TOO_LONG,
            );
        });

        it.each(["stored", "gone"] as const)("copies every row of the displayed path in order when the leaf is %s", async (leaf) => {
            const { path } = await longChat();

            if (leaf === "stored") {
                await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { activeLeafMessageId: path.at(-1)?.id }));
            }

            const target = await newThread();
            const copied = await harness.action(
                async (ctx: any) =>
                    await ctx.runAction(cloneThread, {
                        batchSize: 10,
                        copyUserIdForVectorSearch: true,
                        sourceThreadId: threadId,
                        statuses: ["success"],
                        targetThreadId: target,
                    }),
            );

            expect(copied).toBe(path.length);
            expect(await copiedTexts(target)).toStrictEqual(
                path.map((row) => {
                    return { order: row.order, text: row.text };
                }),
            );
        });

        it("ends a fork exactly where the displayed path says, paging a few rows at a time", async () => {
            const { path } = await longChat();
            const page = 7;
            const pagedBounds = { maxPages: 100, pageSize: page };
            const resolve = async (target: Record<string, unknown>, bounds: Record<string, unknown> = pagedBounds) =>
                await countingMessageRows(
                    async () => await harness.run(async (ctx: any) => await ctx.runQuery(resolveForkEnd, { ...target, ...bounds, threadId })),
                );
            const middle = Math.floor(path.length / 2) - (Math.floor(path.length / 2) % 2);

            const whole = await resolve({});

            expect(whole.result).toStrictEqual({ endId: path.at(-1)?.id, index: path.length - 1 });
            // Never more than a page (or a descent's few candidates) in one statement, though the thread holds far more.
            expect(whole.largest).toBeLessThanOrEqual(page);

            // A user row stands alone, an assistant row is its own message here: both resolve by id, and the legacy index agrees.
            const byId = await resolve({ messageId: path[middle]?.id });
            const byIndex = await resolve({ index: middle + 1 });
            const everyRow = await allRows();
            const abandoned = await resolve({ messageId: everyRow[0]?._id });

            expect(byId.result).toStrictEqual({ endId: path[middle]?.id, index: middle });
            expect(byIndex.result).toStrictEqual({ endId: path[middle + 1]?.id, index: middle + 1 });
            // Off the displayed path: the abandoned side's rows do not resolve.
            expect(abandoned.result).toBeNull();
        });

        it("refuses a path past the page ceiling with a typed error, never an answer that looks like 'not on the path'", async () => {
            await longChat();

            await expect(harness.run(async (ctx: any) => await ctx.runQuery(resolveForkEnd, { maxPages: 3, pageSize: 7, threadId }))).rejects.toThrow(TOO_LONG);
        });

        it("reads a thread that never branched the way it always did: every row, in order", async () => {
            // A thread of its own, with no stored leaf (the `beforeEach` thread has one); `beforeEach` makes the next test a fresh one.
            threadId = await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "Linear", userId: OWNER }));

            const linear: string[] = [];

            for (let turn = 0; turn < 20; turn += 1) {
                await insertRow(`u${turn}`, turn, 0, { content: `question ${turn}`, role: "user" });
                await insertRow(`a${turn}`, turn, 1, assistantText(`answer ${turn}`));
                linear.push(ids[`u${turn}`] as string, ids[`a${turn}`] as string);
            }

            const resolve = async (target: Record<string, unknown>) =>
                await harness.run(async (ctx: any) => await ctx.runQuery(resolveForkEnd, { ...target, maxPages: 100, pageSize: 3, threadId }));

            expect(await resolve({})).toStrictEqual({ endId: linear.at(-1), index: linear.length - 1 });
            expect(await resolve({ index: 5 })).toStrictEqual({ endId: linear[5], index: 5 });
            expect(await resolve({ messageId: linear[12] })).toStrictEqual({ endId: linear[12], index: 12 });
        });

        it("ends a thread that never branched where the context readers cut it, though a retry names an explicit parent", async () => {
            threadId = await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "Retried", userId: OWNER }));

            // A reply that failed, and its retry: `failPendingSteps` gives the retry an explicit parent in a thread with no stored leaf.
            await insertRow("u1", 0, 0, { content: "question", role: "user" });
            await insertRow("failed", 0, 1, assistantText("half"), { status: "failed" });
            await insertRow("retry", 0, 2, assistantText("whole"), { parentMessageId: ids.u1 });
            await insertRow("u2", 1, 0, { content: "more", role: "user" });
            await insertRow("a2", 1, 1, assistantText("sure"));

            const targets: Record<string, unknown>[] = [{}, { index: 0 }, { index: 1 }, { index: 2 }, { index: 3 }, { index: 4 }];

            for (const name of ["u1", "failed", "retry", "u2", "a2"]) {
                targets.push({ messageId: ids[name] });
            }

            for (const target of targets) {
                const end: any = await harness.run(async (ctx: any) => await ctx.runQuery(resolveForkEnd, { ...target, maxPages: 100, pageSize: 2, threadId }));
                const context: string[] = await harness.run(async (ctx: any) => await forkContextIds(ctx, { ...target, threadId }));

                expect(end?.endId, JSON.stringify(target)).toBe(context.at(-1));
            }
        });

        it("ends a fork where the context readers cut it on a long chat whose leaf is gone", async () => {
            const { path } = await longChat();

            for (const target of [{}, { index: 40 }, { messageId: path[100]?.id }, { messageId: path.at(-1)?.id }]) {
                const end: any = await harness.run(async (ctx: any) => await ctx.runQuery(resolveForkEnd, { ...target, threadId }));
                const context: string[] = await harness.run(async (ctx: any) => await forkContextIds(ctx, { ...target, threadId }));

                expect(end?.endId, JSON.stringify(target)).toBe(context.at(-1));
            }
        });

        it("finds the leaf below a prompt with many sibling replies without reading the siblings", async () => {
            await addInactiveBranches();

            const deleted = await harness.run(async (ctx: any) => {
                const gone = await ctx.db.insert("messages", {
                    message: assistantText("deleted"),
                    order: 99,
                    status: "success",
                    stepOrder: 0,
                    threadId,
                    tool: false,
                    userId: OWNER,
                });

                await ctx.db.delete("messages", gone);
                await ctx.db.patch("threads", threadId, { activeLeafMessageId: gone });

                return gone as string;
            });
            const everyRow = await allRows();
            const expected = resolveActivePath(buildBranchTree(everyRow), deleted);
            const { largest, result } = await countingMessageRows(
                async () => await harness.run(async (ctx: any) => await ctx.runQuery(forkPathSlice, { limit: FORK_PATH_SLICE_MAX, threadId })),
            );

            // The latest of 150 replies to u1 ends the path: found by one bounded read of u1's children, not by reading all of them.
            expect(expected).toHaveLength(2);
            expect(result.ids).toStrictEqual(expected.toReversed());
            expect(largest).toBeLessThan(INACTIVE / 5);
        });
    });
});

describe("listActivePathPage past 25 rows", () => {
    const readThread = async () => await harness.run(async (ctx: any) => await ctx.db.get("threads", threadId));

    const pageThrough = async (numberItems: number) => {
        const thread = await readThread();
        const collected: string[] = [];
        const branches = new Map<string, unknown>();
        let cursor: string | null = null;

        for (let guard = 0; guard < 100; guard += 1) {
            const page: any = await harness.run(async (ctx: any) => await listActivePathPage(ctx, thread, { cursor, numItems: numberItems }));

            collected.push(...page.page.map((row: { _id: string }) => row._id));

            for (const [id, branch] of page.branches) {
                branches.set(id, branch);
            }

            if (page.isDone) {
                break;
            }

            cursor = page.continueCursor;
        }

        return { branches, collected, thread };
    };

    beforeEach(async () => {
        // A thread of its own; `allRows` reads the whole table, so empty it too.
        await harness.run(async (ctx: any) => {
            const existing = await ctx.db.query("messages").collect();

            for (const row of existing) {
                await ctx.db.delete("messages", row._id);
            }
        });
        threadId = await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "Long", userId: OWNER }));

        // 20 legacy turns, each a prompt and a two-step reply: 60 rows, no parent ids.
        for (let turn = 0; turn < 20; turn += 1) {
            await insertRow(`u${String(turn)}`, turn, 0, { content: `q${String(turn)}`, role: "user" });
            await insertRow(`a${String(turn)}`, turn, 1, assistantText(`a${String(turn)}`));
            await insertRow(`a${String(turn)}b`, turn, 2, assistantText(`a${String(turn)} more`));
        }

        // Regenerate turn 8, then carry on for 12 turns from the new reply.
        await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { activeLeafMessageId: ids.u8 }));
        await addMessages({ failPendingSteps: true, messages: [{ message: assistantText("a8 again") }], promptMessageId: ids.u8 });

        for (let turn = 0; turn < 12; turn += 1) {
            await addMessages({
                messages: [{ message: { content: `later ${String(turn)}`, role: "user" } }, { message: assistantText(`reply ${String(turn)}`) }],
            });
        }

        // Edit prompt 3 as a sibling (what `saveEditedSibling` stores), and reply.
        const edited = await addMessages({ messages: [{ message: { content: "q3 edited", role: "user" } }], parentMessageId: ids.a2b });

        await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { activeLeafMessageId: edited.messages[0]?._id }));
        await addMessages({ messages: [{ message: assistantText("a3 edited") }] });
    });

    it("pages the active path exactly as the whole-tree resolution does", async () => {
        const rows = await allRows();
        const tree = buildBranchTree(rows);
        const regeneratedLeaf = (rows as { _id: string; text?: string }[]).find((row) => row.text === "reply 11")?._id;
        const lengths: number[] = [];

        // The edited branch, then the long regenerated one.
        for (const leaf of [undefined, regeneratedLeaf]) {
            if (leaf) {
                await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { activeLeafMessageId: leaf }));
            }

            const { branches, collected, thread } = await pageThrough(7);
            const expected = resolveActivePath(tree, thread.activeLeafMessageId).toReversed();

            expect(collected).toStrictEqual(expected);

            for (const id of expected) {
                expect(branches.get(id)).toStrictEqual(branchInfo(tree, id));
            }

            lengths.push(expected.length);
        }

        expect(lengths[0]).toBe(11);
        expect(lengths[1]).toBeGreaterThan(25);
    });

    it("keeps the stored leaf current, so the latest reply ends the path", async () => {
        const { collected } = await pageThrough(10);
        const rows = await allRows();
        const newest = rows.toSorted((a, b) => b.order - a.order || b.stepOrder - a.stepOrder)[0];

        expect(collected[0]).toBe(newest?._id);
        const thread = await readThread();

        expect(thread.activeLeafMessageId).toBe(newest?._id);
    });

    it("follows a switch into an older branch", async () => {
        await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { activeLeafMessageId: ids.a19b }));

        const { collected } = await pageThrough(9);
        const tree = buildBranchTree(await allRows());

        expect(collected).toStrictEqual(resolveActivePath(tree, ids.a19b).toReversed());
        expect(collected).toHaveLength(60);
    });

    it("grows a pinned first page by the rows added after it", async () => {
        const thread = await readThread();
        const first: any = await harness.run(async (ctx: any) => await listActivePathPage(ctx, thread, { cursor: null, numItems: 5 }));

        await addMessages({ messages: [{ message: { content: "one more", role: "user" } }] });

        const grown = await readThread();
        const pinned: any = await harness.run(
            async (ctx: any) => await listActivePathPage(ctx, grown, { cursor: null, endCursor: first.continueCursor, numItems: 5 }),
        );

        expect(pinned.page).toHaveLength(6);
        expect(pinned.page.slice(1).map((row: { _id: string }) => row._id)).toStrictEqual(first.page.map((row: { _id: string }) => row._id));
        expect(pinned.continueCursor).toBe(first.continueCursor);
    });
});

describe("editing an assistant reply in place", () => {
    const toolCall = { input: {}, toolCallId: "c1", toolName: "search", type: "tool-call" };

    beforeEach(async () => {
        // A branched thread: replies rA and rB both answer u3, and share its
        // order 3. rA is the displayed one; rB is its sibling, off the path.
        await insertRow("u3", 2, 0, { content: "question", role: "user" });
        await insertRow("rA0", 3, 0, { content: [{ text: "Let me check.", type: "text" }, toolCall], role: "assistant" }, { parentMessageId: ids.u3 });
        await insertRow(
            "rA1",
            3,
            1,
            { content: [{ output: { type: "text", value: "hits" }, toolCallId: "c1", toolName: "search", type: "tool-result" }], role: "tool" },
            { tool: true },
        );
        await insertRow(
            "rA2",
            3,
            2,
            {
                content: [
                    { text: "Answer A.", type: "text" },
                    { image: "storage:key", type: "image" },
                ],
                role: "assistant",
            },
            { text: "Answer A." },
        );
        await insertRow("rB0", 3, 3, { content: [{ text: "Answer B.", type: "text" }], role: "assistant" }, { parentMessageId: ids.u3 });
        await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { activeLeafMessageId: ids.rA2 }));
    });

    const edit = async (messageId: string, text: string, userId = OWNER) =>
        await harness.run(async (ctx: any) => await editAssistantReplyHandler(ctx, { messageId, text, threadId: threadId as never, userId }));

    const byId = async () => {
        const rows = await allRows();

        return new Map(rows.map((row) => [row._id, row]));
    };

    const idOf = (name: string): string => {
        const id = ids[name];

        if (!id) {
            throw new Error(`no fixture row ${name}`);
        }

        return id;
    };

    it("marks the chat as holding others' words only when the session is not the owner's own", async () => {
        const mark = async () => ((await harness.run(async (ctx: any) => await ctx.db.get("threads", threadId))) as { othersWordsAt?: number }).othersWordsAt;

        await edit(ids.rA0 as string, "The owner's revision.");
        expect(await mark()).toBeUndefined();

        await harness.run(
            async (ctx: any) =>
                await editAssistantReplyHandler(ctx, {
                    messageId: ids.rA0 as string,
                    notOwn: true,
                    text: "An admin's revision.",
                    threadId: threadId as never,
                    userId: OWNER,
                }),
        );
        expect(await mark()).toEqual(expect.any(Number));
    });

    it("marks the chat when the owner's own revision quotes someone else", async () => {
        const mark = async () => ((await harness.run(async (ctx: any) => await ctx.db.get("threads", threadId))) as { othersWordsAt?: number }).othersWordsAt;

        await edit(ids.rA0 as string, "> What a colleague wrote\n\nMy answer.");
        expect(await mark()).toEqual(expect.any(Number));
    });

    it("rewrites the displayed reply, keeps the sibling and the tool and media parts, and adds no row", async () => {
        const before = await byId();

        await edit(ids.rA0 as string, "Revised answer.");

        const after = await byId();

        expect(after.size).toBe(before.size);
        expect(after.get(idOf("rA2"))).toMatchObject({
            message: {
                content: [
                    { text: "Revised answer.", type: "text" },
                    { image: "storage:key", type: "image" },
                ],
                role: "assistant",
            },
            text: "Revised answer.",
        });
        expect(after.get(idOf("rA0"))).toMatchObject({ message: { content: [toolCall] } });
        expect(after.get(idOf("rA1"))).toStrictEqual(before.get(idOf("rA1")));
        expect(after.get(idOf("rB0"))).toStrictEqual(before.get(idOf("rB0")));
        expect(after.get(idOf("rA2"))?.parentMessageId).toBe(before.get(idOf("rA2"))?.parentMessageId);
    });

    it("drops the context summaries that cover the edited reply, keeps the ones that end above it, and moves the epoch", async () => {
        const summary = async (coveredUpToMessageId: string, text: string) =>
            await harness.run(
                async (ctx: any) =>
                    await ctx.db.insert("threadContextSummaries", {
                        coveredCount: 1,
                        coveredUpToMessageId,
                        createdAt: 1,
                        summary: text,
                        taintedBy: [],
                        threadId,
                        userId: OWNER,
                    }),
            );

        // u3 (turn 2) is above the edited reply (turn 3); rA2 is the reply itself.
        await summary(ids.u3 as string, "Earlier turns.");
        await summary(ids.rA2 as string, "The old answer said A.");

        await edit(ids.rA0 as string, "Revised answer.");

        const left = (await harness.run(async (ctx: any) => await ctx.db.query("threadContextSummaries").collect())) as { summary: string }[];

        expect(left.map((row) => row.summary)).toStrictEqual(["Earlier turns."]);
        expect(((await harness.run(async (ctx: any) => await ctx.db.get("threads", threadId))) as { summaryEpoch?: number }).summaryEpoch).toBe(1);
    });

    it("writes nothing when the same text is saved again", async () => {
        await edit(ids.rA0 as string, "Revised answer.");

        const once = await allRows();

        await edit(ids.rA0 as string, "Revised answer.");

        expect(await allRows()).toStrictEqual(once);
    });

    it("refuses another user's thread", async () => {
        await expect(edit(ids.rA0 as string, "Hijacked.", "someone-else")).rejects.toMatchObject({
            code: "FORBIDDEN",
            message: "Cannot modify another user's thread",
        });
    });

    it("refuses a sibling reply that is not on the displayed path", async () => {
        await expect(edit(ids.rB0 as string, "Off path.")).rejects.toMatchObject({ code: "BAD_REQUEST", message: "Message is not on the displayed path" });
    });
});

describe("saving an edited prompt", () => {
    it("ends the goal the thread was working toward", async () => {
        const goalId = await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("threadGoals", {
                    config: { model: "m" },
                    costMicrodollars: 0,
                    createdAt: 1,
                    maxCostMicrodollars: 1,
                    maxRounds: 5,
                    promptMessageId: ids.u1,
                    round: 1,
                    startMessageId: ids.u1,
                    status: "active",
                    text: "Ship it",
                    threadId,
                    updatedAt: 1,
                    userId: OWNER,
                    verdicts: [],
                }),
        );

        await harness.run(
            async (ctx: any) =>
                await saveEditedSiblingHandler(ctx, {
                    message: { content: [{ text: "edited", type: "text" }], role: "user" },
                    originalMessageId: ids.u1 as never,
                    userId: OWNER,
                }),
        );

        expect(await harness.run(async (ctx: any) => await ctx.db.get("threadGoals", goalId))).toMatchObject({ status: "stopped", stopReason: "superseded" });
    });
});

describe("copying messages that carry many large files", () => {
    const MESSAGES = 10;
    const FILES_PER_MESSAGE = 3;
    // Extracted text of 1.5 MB a file: every file row read in a transaction is charged whole, so the 30 of them pass the 32 MiB transaction read limit when linked in one batch.
    const LARGE_TEXT = "x".repeat(1_500_000);

    const newFile = async (hash: string): Promise<string> =>
        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("chatFiles", {
                    extractedText: LARGE_TEXT,
                    extractionStatus: "completed",
                    filename: `${hash}.txt`,
                    hash,
                    lastTouchedAt: 1,
                    mediaType: "text/plain",
                    refcount: 0,
                    storageId: `storage-${hash}`,
                }),
        );

    const sourceWithFiles = async (): Promise<{ fileIdsOf: string[][]; source: string }> => {
        const source: string = await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "Source", userId: OWNER }));
        const fileIdsOf: string[][] = [];

        for (let message = 0; message < MESSAGES; message += 1) {
            const files: string[] = [];

            for (let file = 0; file < FILES_PER_MESSAGE; file += 1) {
                files.push(await newFile(`big-${message}-${file}`));
            }

            fileIdsOf.push(files);
            await harness.run(
                async (ctx: any) =>
                    await addMessagesHandler(ctx, {
                        messages: [
                            { fileIds: files, message: { content: [{ text: `message ${message}`, type: "text" }], role: "user" }, status: "success" } as never,
                        ],
                        threadId: source as never,
                        userId: OWNER,
                    }),
            );
        }

        return { fileIdsOf, source };
    };

    it("copies every message and file link in order, each transaction linking at most the file cap", async () => {
        const { fileIdsOf, source } = await sourceWithFiles();
        const target: string = await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "Copy", userId: OWNER }));
        const batches: number[] = [];
        const original = (cloneMessageBatch as any).handler;
        const spy = vi.spyOn(cloneMessageBatch as any, "handler").mockImplementation(async (...parameters: any[]) => {
            const result = await original(...parameters);

            batches.push(result.numCopied);

            return result;
        });

        try {
            // As `forkHostThreadRun` copies: ten rows to a batch.
            const copied = await harness.action(
                async (ctx: any) =>
                    await ctx.runAction(cloneThread, { batchSize: MESSAGES, sourceThreadId: source, statuses: ["success"], targetThreadId: target }),
            );

            expect(copied).toBe(MESSAGES);
        } finally {
            spy.mockRestore();
        }

        const targetRows: any[] = await harness.run(
            async (ctx: any) =>
                await ctx.db
                    .query("messages")
                    .withIndex("by_threadId_order_stepOrder", (q: any) => q.eq("threadId", target))
                    .collect(),
        );
        const copiedRows = targetRows.filter((row) => row.fileIds);

        expect(copiedRows.map((row) => row.message.content[0].text)).toStrictEqual(Array.from({ length: MESSAGES }, (_, index) => `message ${index}`));
        expect(copiedRows.map((row) => row.fileIds)).toStrictEqual(fileIdsOf);

        const links: any[] = await harness.run(
            async (ctx: any) =>
                await ctx.db
                    .query("chatFileThreads")
                    .withIndex("by_threadId", (q: any) => q.eq("threadId", target))
                    .collect(),
        );

        expect(links.map((link) => link.fileId).toSorted((a, b) => a.localeCompare(b))).toStrictEqual(fileIdsOf.flat().toSorted((a, b) => a.localeCompare(b)));

        for (const fileId of fileIdsOf.flat()) {
            // One reference from the source message, one from its copy.
            const file: any = await harness.run(async (ctx: any) => await ctx.db.get("chatFiles", fileId));

            expect(file.refcount).toBe(2);
        }

        // The batch of ten messages (30 file references) was cut: copies run newest first, so each call took the next `numCopied`
        // messages of the source, and none linked more than the cap (a message always carries three).
        expect(batches.reduce((sum, count) => sum + count, 0)).toBe(MESSAGES);
        expect(batches.length).toBeGreaterThan(1);

        for (const count of batches) {
            expect(count * FILES_PER_MESSAGE).toBeLessThanOrEqual(Math.max(FORK_COPY_MAX_FILE_REFS, FILES_PER_MESSAGE));
        }
        // Seeding and copying tens of MB of file text is slow on a loaded runner.
    }, 60_000);

    it("copies a message that alone carries more files than the cap", async () => {
        const source: string = await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "Source", userId: OWNER }));
        const target: string = await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "Copy", userId: OWNER }));
        const files: string[] = [];

        for (let file = 0; file < FORK_COPY_MAX_FILE_REFS + 3; file += 1) {
            files.push(await newFile(`wide-${file}`));
        }

        await harness.run(
            async (ctx: any) =>
                await addMessagesHandler(ctx, {
                    messages: [{ fileIds: files, message: { content: [{ text: "wide", type: "text" }], role: "user" }, status: "success" } as never],
                    threadId: source as never,
                    userId: OWNER,
                }),
        );

        const copied = await harness.action(
            async (ctx: any) => await ctx.runAction(cloneThread, { sourceThreadId: source, statuses: ["success"], targetThreadId: target }),
        );

        expect(copied).toBe(1);
    }, 20_000); // Copies files past the cap in several transactions; over the 5 s default on a loaded CI runner.
});

describe("forking a chat longer than the fork-end page ceiling", () => {
    // The search ceiling is `maxPages` pages of `pageSize` rows (25 of 200 in production); smaller pages put the same shape in a fixture of 550 rows.
    const MAX_PAGES = 25;
    const PAGE_ROWS = 20;
    const CEILING_ROWS = MAX_PAGES * PAGE_ROWS;
    // The chat is past the ceiling, and the copy and the displayed position still reach the top.
    const ROWS = CEILING_ROWS + 50;

    const seedLongPath = async (branched: boolean): Promise<string[]> => {
        threadId = await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "Long", userId: OWNER }));

        const path: string[] = [];

        await harness.run(async (ctx: any) => {
            for (let turn = 0; turn < ROWS / 2; turn += 1) {
                path.push(
                    await ctx.db.insert("messages", {
                        message: { content: `question ${turn}`, role: "user" },
                        order: turn,
                        status: "success",
                        stepOrder: 0,
                        threadId,
                        tool: false,
                        userId: OWNER,
                    }),
                    await ctx.db.insert("messages", {
                        message: assistantText(`answer ${turn}`),
                        order: turn,
                        status: "success",
                        stepOrder: 1,
                        threadId,
                        tool: false,
                        userId: OWNER,
                    }),
                );
            }

            if (branched) {
                await ctx.db.patch("threads", threadId, { activeLeafMessageId: path.at(-1) });
            }
        });

        return path;
    };

    const fork = async (target: { messageId?: string }) =>
        await harness.action(
            async (ctx: any) => await forkEndByPaging(ctx, { ...target, maxPages: MAX_PAGES, pageSize: PAGE_ROWS, threadId: threadId as never }),
        );

    it.each([true, false])(
        "ends a fork at the newest message and with no branch point, past the ceiling, copying every row (branched: %s)",
        async (branched) => {
            const path = await seedLongPath(branched);
            const last = path.at(-1) as string;
            const expected = { endId: last, index: ROWS - 1 };

            expect(await fork({ messageId: last })).toStrictEqual(expected);
            expect(await fork({})).toStrictEqual(expected);

            // The stored display position reads back as every row, so the parent's side of the branch is cut where the copy was.
            const context: string[] = await harness.run(async (ctx: any) => await forkContextIds(ctx, { index: expected.index, threadId }));

            expect(context).toHaveLength(ROWS);

            // An unbranched source is copied by cursor, not along a path: that read stops at 1,024 rows whatever the fork end is (also with
            // no `upToAndIncludingMessageId`), which is not this change's to fix, so only the branched copy is asserted whole.
            if (!branched) {
                return;
            }

            const target = await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "Copy", userId: OWNER }));
            const copied = await harness.action(
                async (ctx: any) =>
                    await ctx.runAction(cloneThread, {
                        // As the other copy tests: the harness trips its trigger-depth limit on more than 50 inserts at once.
                        batchSize: 10,
                        sourceThreadId: threadId,
                        statuses: ["success"],
                        targetThreadId: target,
                        upToAndIncludingMessageId: expected.endId,
                    }),
            );

            expect(copied).toBe(ROWS);
        },
    );

    it("counts the display position from the top for a target the search reaches", async () => {
        const path = await seedLongPath(true);

        // 60 rows below the top is 489 from the newest: inside the ceiling.
        expect(await fork({ messageId: path[60] })).toStrictEqual({ endId: path[60], index: 60 });
        expect(await fork({ messageId: path[ROWS - CEILING_ROWS + 10] })).toStrictEqual({
            endId: path[ROWS - CEILING_ROWS + 10],
            index: ROWS - CEILING_ROWS + 10,
        });
    });

    it("refuses a target deeper than the ceiling with the typed error, never 'not on the path'", async () => {
        const path = await seedLongPath(true);

        await expect(fork({ messageId: path[0] })).rejects.toThrow(TOO_LONG);
        await expect(fork({ messageId: path[ROWS - CEILING_ROWS - 10] })).rejects.toThrow(TOO_LONG);
    });
});

describe("a fork-end page of rows near the 2 MB row maximum", () => {
    const ROW_TEXT = 1_800_000;
    // What one transaction may read (32 MiB, `FORK_READ_BYTES`'s other half is the headroom under it).
    const TRANSACTION_READ_BYTES = 32 * 1024 * 1024;
    const TURNS = 12;

    const seedBigPath = async (branched: boolean, rowCount = TURNS * 2): Promise<string[]> => {
        threadId = await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "Big rows", userId: OWNER }));

        const path: string[] = [];

        // One transaction per row: the rows together are past the 32 MiB a transaction may write.
        for (let turn = 0; turn * 2 < rowCount; turn += 1) {
            for (const [stepOrder, role] of [
                [0, "user"],
                [1, "assistant"],
            ] as const) {
                if (path.length >= rowCount) {
                    break;
                }

                const text = `${role} ${turn} `.padEnd(ROW_TEXT, "x");

                path.push(
                    await harness.run(
                        async (ctx: any) =>
                            await ctx.db.insert("messages", {
                                message: role === "user" ? { content: text, role } : assistantText(text),
                                order: turn,
                                status: "success",
                                stepOrder,
                                threadId,
                                tool: false,
                                userId: OWNER,
                            }),
                    ),
                );
            }
        }

        if (branched) {
            await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { activeLeafMessageId: path.at(-1) }));
        }

        return path;
    };

    /** Counts the stored bytes the `messages` statements hand back between two `take()` calls. */
    const measure = () => {
        let bytes = 0;
        // Every `messages` statement alone: the rows it handed back and their stored size.
        const reads: { bytes: number; rows: number }[] = [];
        const { prepare } = DatabaseSync.prototype;
        const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function countingPrepare(this: DatabaseSync, sql: string) {
            const statement = prepare.call(this, sql);

            if (!sql.includes('FROM "messages"')) {
                return statement;
            }

            const { all } = statement;

            statement.all = function countingAll(this: StatementSync, ...parameters: never[]) {
                const found = (all as (...args: unknown[]) => unknown[]).apply(this, parameters);

                const size = JSON.stringify(found).length;

                bytes += size;
                reads.push({ bytes: size, rows: found.length });

                return found;
            } as unknown as typeof statement.all;

            return statement;
        });

        return {
            reads,
            restore: () => spy.mockRestore(),
            take: () => {
                const taken = bytes;

                bytes = 0;

                return taken;
            },
        };
    };

    /** `forkEndByPaging` with one transaction per page, as the platform runs each `runQuery` (the harness would share one across an action). */
    const pagedFork = async (target: { messageId?: string }) => {
        const meter = measure();
        const perQuery: number[] = [];
        let descents = 0;

        try {
            const result = await forkEndByPaging(
                {
                    runQuery: async (reference: any, args: any) => {
                        meter.take();

                        const answer = await harness.run(async (ctx: any) => await ctx.runQuery(reference, args));

                        perQuery.push(meter.take());
                        // A page that ran out of its budget before the leaf was found: the next one continues the descent.
                        descents += answer.descending === undefined ? 0 : 1;

                        return answer;
                    },
                } as never,
                { ...target, threadId: threadId as never },
            );

            return { descents, perQuery, reads: meter.reads, result };
        } finally {
            meter.restore();
        }
    };

    it.each([true, false])(
        "ends each page by the bytes it read, continues from the last row read, and still finds the end (branched: %s)",
        async (branched) => {
            const path = await seedBigPath(branched);
            const newest = path.at(-1) as string;

            const whole = await pagedFork({});

            expect(whole.result).toStrictEqual({ endId: newest, index: path.length - 1 });
            // Far fewer rows than a page of 200 fits the budget, so the path takes several pages…
            expect(whole.perQuery.length).toBeGreaterThan(1);

            // …the path is more than one transaction may read, so a page by rows alone could not have read it…
            expect(whole.perQuery.reduce((sum, bytes) => sum + bytes, 0)).toBeGreaterThan(TRANSACTION_READ_BYTES);

            // …and each page stays under the limit: the budget, the two rows the walk always takes past it, and the page's start row.
            for (const bytes of whole.perQuery) {
                expect(bytes).toBeLessThan(TRANSACTION_READ_BYTES);
                expect(bytes).toBeLessThanOrEqual(FORK_READ_BYTES + 5 * ROW_MAX_BYTES);
            }

            // The display position is counted from the top over every page: a row skipped at a cut would shift it.
            const deep = await pagedFork({ messageId: path[3] });

            expect(deep.result).toStrictEqual({ endId: path[3], index: 3 });

            const top = await pagedFork({ messageId: path[0] });

            expect(top.result).toStrictEqual({ endId: path[0], index: 0 });
        },
        120_000,
    );

    it("answers a single-query fork end that cannot fit the budget with the typed error", async () => {
        await seedBigPath(true);

        await expect(harness.run(async (ctx: any) => await ctx.runQuery(resolveForkEnd, { threadId }))).rejects.toThrow(TOO_LONG);
    }, 60_000);

    it("still answers a single-query fork end for a branched chat just under the read budget: the leaf is counted once", async () => {
        // 9 rows of about 1.8 MB: 16.2 MB of the 16.8 MB (16 MiB) budget, so counting the leaf twice (once to find it, once in the walk)
        // would pass it.
        const path = await seedBigPath(true, 9);

        await expect(harness.run(async (ctx: any) => await ctx.runQuery(resolveForkEnd, { threadId }))).resolves.toStrictEqual({
            endId: path.at(-1),
            index: path.length - 1,
        });
    }, 60_000);

    describe("rows whose explicit parent is a LATER row", () => {
        /**
         * `rowCount` big rows on the active path, each naming one big row stored after them as its parent. That parent is ignored (the
         * walk falls back to the previous row) but is still read for every step, so the walk's reads are about twice its rows'.
         */
        const seedForwardParents = async (rowCount: number): Promise<string[]> => {
            const path = await seedBigPath(true, rowCount);
            const late = await harness.run(
                async (ctx: any) =>
                    await ctx.db.insert("messages", {
                        message: { content: "late ".padEnd(ROW_TEXT, "x"), role: "user" },
                        order: rowCount,
                        parentMessageId: BRANCH_ROOT,
                        status: "success",
                        stepOrder: 0,
                        threadId,
                        tool: false,
                        userId: OWNER,
                    }),
            );

            for (const id of path) {
                await harness.run(async (ctx: any) => await ctx.db.patch("messages", id, { parentMessageId: late }));
            }

            return path;
        };

        it("charges the forward-parent reads to the meter, so a walk that reads them past the budget stops", async () => {
            // 9 rows are 16.2 MB of the 16.8 MB budget, but each step also reads the 1.8 MB forward parent: 32.4 MB in all.
            const path = await seedForwardParents(9);
            const reads = measure();

            try {
                const walked = await harness.run(async (ctx: any) => {
                    const from = await ctx.db.get("messages", path.at(-1));
                    const meter = { limit: FORK_READ_BYTES, used: 0 };

                    return { ...(await walkPath(ctx, threadId as never, from, { limit: Infinity, meter })), meter };
                });

                // The walk ended early at the budget, with the row it would continue from…
                expect(walked.rows.length).toBeLessThan(path.length);
                expect(walked.next).not.toBeNull();
                // …and what it read is what the meter counted, which stays at the budget and the rows the walk takes past it.
                expect(walked.meter.used).toBeGreaterThanOrEqual(FORK_READ_BYTES);
                expect(reads.reads.reduce((sum, read) => sum + read.bytes, 0)).toBeLessThanOrEqual(FORK_READ_BYTES + 3 * ROW_MAX_BYTES);
            } finally {
                reads.restore();
            }
        }, 60_000);

        it("answers a single-query fork end that only the forward-parent reads push past the budget with the typed error", async () => {
            await seedForwardParents(6);

            await expect(harness.run(async (ctx: any) => await ctx.runQuery(resolveForkEnd, { threadId }))).rejects.toThrow(TOO_LONG);
        }, 60_000);

        it("reads the same rows as before when the parents are valid: a parent is charged once", async () => {
            // 9 rows of about 1.8 MB are 16.2 MB of the budget; a parent charged twice (once to follow it, once as the next row) would pass it.
            const path = await seedBigPath(true, 9);

            await harness.run(async (ctx: any) => {
                for (const [index, id] of path.entries()) {
                    if (index > 0) {
                        await ctx.db.patch("messages", id, { parentMessageId: path[index - 1] });
                    }
                }
            });

            const walked = await harness.run(async (ctx: any) => {
                const from = await ctx.db.get("messages", path.at(-1));
                const meter = { limit: FORK_READ_BYTES, used: 0 };

                return { ...(await walkPath(ctx, threadId as never, from, { limit: Infinity, meter })), meter };
            });

            expect(walked.rows.map((row: { _id: string }) => row._id)).toStrictEqual(path.toReversed());
            expect(walked.next).toBeNull();
        }, 60_000);
    });

    /** `settledMessageIdByPaging` with one transaction per page, as `pagedFork` runs `forkEndByPaging`. */
    const pagedSettled = async (pageSize?: number) => {
        const meter = measure();
        const perQuery: number[] = [];
        let descents = 0;

        try {
            const result = await settledMessageIdByPaging(
                {
                    runQuery: async (reference: any, args: any) => {
                        meter.take();

                        const answer = await harness.run(async (ctx: any) => await ctx.runQuery(reference, args));

                        perQuery.push(meter.take());
                        descents += answer.descending === undefined ? 0 : 1;

                        return answer;
                    },
                } as never,
                { pageSize, threadId: threadId as never },
            );

            return { descents, perQuery, reads: meter.reads, result };
        } finally {
            meter.restore();
        }
    };

    /** Turn 3's reply (`path[7]`) holds a tool call; `answered` stores its result in a row of its own after it, in the same message. */
    const callInTurnThree = async (path: string[], answered: boolean) => {
        await harness.run(async (ctx: any) => {
            await ctx.db.patch("messages", path[7], {
                message: {
                    content: [
                        { text: "assistant 3 ".padEnd(ROW_TEXT, "x"), type: "text" },
                        { input: {}, toolCallId: "c1", toolName: "lookup", type: "tool-call" },
                    ],
                    role: "assistant",
                },
            });
        });

        if (answered) {
            await harness.run(async (ctx: any) => {
                await ctx.db.insert("messages", {
                    message: {
                        content: [{ output: { type: "text", value: "done".padEnd(ROW_TEXT, "y") }, toolCallId: "c1", toolName: "lookup", type: "tool-result" }],
                        role: "tool",
                    },
                    order: 3,
                    status: "success",
                    stepOrder: 2,
                    threadId,
                    tool: true,
                    userId: OWNER,
                });
            });
        }
    };

    it.each([true, false])(
        "finds the last settled message with every page under the read budget, though the path is more than a transaction may read (branched: %s)",
        async (branched) => {
            const path = await seedBigPath(branched);

            const whole = await pagedSettled();

            expect(whole.result).toBe(path.at(-1));
            // Far fewer rows than a page of 200 fits the budget, so the scan takes several queries…
            expect(whole.perQuery.length).toBeGreaterThan(1);
            // …together more than one transaction may read, so the one-query scan could not have read it…
            expect(whole.perQuery.reduce((sum, bytes) => sum + bytes, 0)).toBeGreaterThan(TRANSACTION_READ_BYTES);

            // …and each stays within the budget, the rows the walk always takes past it, and the page's start row.
            for (const bytes of whole.perQuery) {
                expect(bytes).toBeLessThan(TRANSACTION_READ_BYTES);
                expect(bytes).toBeLessThanOrEqual(FORK_READ_BYTES + 5 * ROW_MAX_BYTES);
            }
        },
        120_000,
    );

    it.each([
        [true, undefined],
        [true, 5],
        [false, 4],
    ])(
        "judges a message that a page boundary cuts through whole, so a call with no result ends the fork before it, answered or not (branched: %s, page: %s)",
        async (branched, pageSize) => {
            const path = await seedBigPath(branched);

            await callInTurnThree(path, false);
            // Turn 3's reply holds a call that never reached a result: the fork ends at the prompt before it, not after the newer replies.
            const unanswered = await pagedSettled(pageSize);

            expect(unanswered.result).toBe(path[6]);

            await callInTurnThree(path, true);
            // The result lands in the same message: it is whole again, and the newest reply is the end.
            const answered = await pagedSettled(pageSize);

            expect(answered.result).toBe(path.at(-1));
        },
        120_000,
    );

    describe("the descent to the leaf, from a stored leaf that is deleted or stale", () => {
        /** Three large sibling replies under turn 2's prompt, off the active path: the descent reads its explicit-child candidates by bytes. */
        const addLargeSiblings = async (path: string[]) => {
            await harness.run(async (ctx: any) => await ctx.db.patch("messages", path[5], { parentMessageId: path[4] }));

            for (let sibling = 0; sibling < 3; sibling += 1) {
                await harness.run(
                    async (ctx: any) =>
                        await ctx.db.insert("messages", {
                            message: assistantText(`sibling ${sibling} `.padEnd(ROW_TEXT, "x")),
                            order: 2,
                            parentMessageId: path[4],
                            status: "success",
                            stepOrder: 0,
                            threadId,
                            tool: false,
                            userId: OWNER,
                        }),
                );
            }
        };

        /** The stored leaf is gone: the last turn's two rows are deleted, and the thread still names the last one. */
        const deleteStoredLeaf = async (path: string[]) => {
            const lastTurn = path.slice(-2);

            for (const id of lastTurn) {
                await harness.run(async (ctx: any) => await ctx.db.delete("messages", id));
            }
        };

        /** A stored leaf that exists but is not the end of the path: the very first row. */
        const makeStoredLeafStale = async (path: string[]) => {
            await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { activeLeafMessageId: path[0] }));
        };

        // What the descent must find: the last row left on the path.
        const cases = [
            ["deleted", deleteStoredLeaf, -3],
            ["stale", makeStoredLeafStale, -1],
        ] as const;

        const withinBudget = (perQuery: number[], reads: { bytes: number; rows: number }[]) => {
            for (const bytes of perQuery) {
                expect(bytes).toBeLessThan(TRANSACTION_READ_BYTES);
                expect(bytes).toBeLessThanOrEqual(FORK_READ_BYTES + 7 * ROW_MAX_BYTES);
            }

            // No single read is more than the budget, nor more rows than a step or a walk batch takes.
            for (const read of reads) {
                expect(read.bytes).toBeLessThanOrEqual(FORK_READ_BYTES);
                expect(read.rows).toBeLessThanOrEqual(Math.ceil(FORK_READ_BYTES / ROW_MAX_BYTES));
            }
        };

        it.each(cases)(
            "ends each fork-end read at the byte budget and continues the descent from the next row, so the leaf is the same (%s)",
            async (_name, breakStoredLeaf, leafAt) => {
                const path = await seedBigPath(true);

                await addLargeSiblings(path);
                await breakStoredLeaf(path);

                const leaf = path.at(leafAt) as string;
                const pathLength = path.length + leafAt + 1;

                const whole = await pagedFork({});

                expect(whole.result).toStrictEqual({ endId: leaf, index: pathLength - 1 });
                // The descent alone reads more than one transaction may, so it took several reads…
                expect(whole.descents).toBeGreaterThan(0);
                expect(whole.perQuery.reduce((sum, bytes) => sum + bytes, 0)).toBeGreaterThan(TRANSACTION_READ_BYTES);
                // …and none of them passed the budget by more than the rows of its last step.
                withinBudget(whole.perQuery, whole.reads);

                const deep = await pagedFork({ messageId: path[3] });

                expect(deep.result).toStrictEqual({ endId: path[3], index: 3 });
            },
            120_000,
        );

        it.each(cases)(
            "ends each settled-scan read at the byte budget and continues the descent from the next row (%s)",
            async (_name, breakStoredLeaf, leafAt) => {
                const path = await seedBigPath(true);

                await addLargeSiblings(path);
                await breakStoredLeaf(path);

                const whole = await pagedSettled();

                expect(whole.result).toBe(path.at(leafAt));
                expect(whole.descents).toBeGreaterThan(0);
                withinBudget(whole.perQuery, whole.reads);
            },
            120_000,
        );

        /** `cloneThread`'s loop over `forkPathSlice`, one transaction per page, `maxLeafSteps` the ceiling of every page. */
        const pagedSlice = async (maxLeafSteps?: number) => {
            const meter = measure();
            const perQuery: number[] = [];
            const pathIds: string[] = [];
            let descents = 0;

            try {
                let page: any = { next: null };
                let descent: { descentSteps?: number; fromMessageId?: string } = {};

                do {
                    meter.take();
                    page = await harness.run(async (ctx: any) => await ctx.runQuery(forkPathSlice, { ...descent, limit: 50, maxLeafSteps, threadId }));
                    perQuery.push(meter.take());
                    pathIds.push(...page.ids);
                    descents += page.descending === undefined ? 0 : 1;
                    descent = { descentSteps: page.descending, fromMessageId: page.next ?? undefined };
                } while (page.next !== null);

                return { descents, ids: pathIds, perQuery, reads: meter.reads };
            } finally {
                meter.restore();
            }
        };

        it.each(cases)(
            "finds the leaf a copy starts from, every read within the budget (%s)",
            async (_name, breakStoredLeaf, leafAt) => {
                const path = await seedBigPath(true);

                await addLargeSiblings(path);
                await breakStoredLeaf(path);

                const { descents, ids: sliced, perQuery, reads } = await pagedSlice();

                // Newest first: the path from the leaf up, every row once and none of the siblings.
                expect(sliced).toStrictEqual(path.slice(0, path.length + leafAt + 1).toReversed());
                expect(descents).toBeGreaterThan(0);
                withinBudget(perQuery, reads);
            },
            120_000,
        );

        it("counts the step ceiling across the reads of one descent, not within each", async () => {
            const path = await seedBigPath(true);

            await deleteStoredLeaf(path);

            // About 9 steps fit one read's budget, and the path is 22 rows: a ceiling of 15 is passed only by the steps of several reads.
            // Past the ceiling across the reads: the typed error, never a result.
            await expect(pagedSlice(15)).rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE", message: expect.stringMatching(TOO_LONG) });

            // Within it, the descent still takes several reads (so 15 was passed by their steps together, not by one read), and ends at the
            // last row left on the path: newest first, every row once.
            const { descents, ids: sliced } = await pagedSlice(30);

            expect(descents).toBeGreaterThan(1);
            expect(sliced).toStrictEqual(path.slice(0, -2).toReversed());
            expect(sliced).toHaveLength(22);
        }, 120_000);

        it("takes the typed error, not a read past the budget, where one transaction must find the leaf", async () => {
            const path = await seedBigPath(true);

            await deleteStoredLeaf(path);

            await expect(harness.run(async (ctx: any) => await ctx.runQuery(resolveForkEnd, { threadId }))).rejects.toThrow(TOO_LONG);
            await expect(harness.run(async (ctx: any) => await ctx.runQuery(lastSettledMessageId, { refuseTooLong: true, threadId }))).rejects.toThrow(
                TOO_LONG,
            );
            await expect(harness.run(async (ctx: any) => await ctx.runQuery(lastSettledMessageId, { threadId }))).resolves.toBeNull();
        }, 120_000);
    });

    it("answers as the one-query scan does where that scan fits one transaction", async () => {
        threadId = await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "Small", userId: OWNER }));

        const rowsIn = [
            ["user", { content: "q1", role: "user" }, 0, 0],
            ["assistant", { content: [{ input: {}, toolCallId: "c1", toolName: "t", type: "tool-call" }], role: "assistant" }, 0, 1],
            ["tool", { content: [{ output: { type: "text", value: "r" }, toolCallId: "c1", toolName: "t", type: "tool-result" }], role: "tool" }, 0, 2],
            ["user", { content: "q2", role: "user" }, 1, 0],
            ["assistant", assistantText("a2"), 1, 1],
            ["assistant", { content: [{ input: {}, toolCallId: "c2", toolName: "t", type: "tool-call" }], role: "assistant" }, 1, 2],
        ] as const;

        for (const [role, message, order, stepOrder] of rowsIn) {
            await harness.run(
                async (ctx: any) =>
                    await ctx.db.insert("messages", {
                        message,
                        order,
                        status: "success",
                        stepOrder,
                        threadId,
                        tool: (role !== "user" && role !== "assistant") || stepOrder === 2,
                        userId: OWNER,
                    }),
            );
        }

        const single = await harness.run(async (ctx: any) => await ctx.runQuery(lastSettledMessageId, { threadId }));

        expect(single).not.toBeNull();

        for (const pageSize of [undefined, 1, 2, 3]) {
            const paged = await pagedSettled(pageSize);

            expect(paged.result).toBe(single);
        }
    });
});
