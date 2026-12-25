/**
 * What a call reads of a 10,000-row thread, by the read path that serves it: a page and a constant, however long the thread is and
 * however far back the page sits. The rows are counted as the database hands them to the engine (`test/db-cost.ts`).
 */
import { lunoraTest } from "@lunora/testing";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { type DbCost, measureDb, warmGlobalDb } from "../../test/db-cost";
import { registeredApi, registerModule } from "../../test/registered-api";
import { getThreadWithData } from "../chat/composite";
import { getThreadExportPage, getThreadUIMessages } from "../chat/functions";
import { readPublicThread } from "../chat/sharing";
import schema from "../schema";
import { resolveLeafRow, STALE_LEAF_MAX_STEPS } from "./branch-rows";
import { getContextPathIds } from "./branches";
import { listMessagesByThreadIdInternal, MESSAGE_PAGE_MAX_ROWS } from "./messages";
import { getThreadInternal, getThreadUsage } from "./threads";

const { registry, sessionFrom } = vi.hoisted(() => {
    return {
        registry: new Map<string, unknown>(),
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: null, id: context.auth.userId, userId: context.auth.userId } : null,
    };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

vi.mock("../auth", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth")>()),
        getAuthUserIdentity: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { subject: context.auth.userId, userId: context.auth.userId } : null,
    };
});

vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal<object>(), registry));

const OWNER = "owner-user";
const ROWS = 10_000;
const TOKEN = "long-public-token";

/** A turn is a prompt, a tool call, its result and an answer that carries usage. Every tenth turn's answer failed. */
const TURN = ["user", "call", "tool", "answer"] as const;

const contentOf = (kind: (typeof TURN)[number], order: number) => {
    const toolCallId = `call-${String(order)}`;

    if (kind === "call") {
        return { content: [{ input: {}, toolCallId, toolName: "search", type: "tool-call" }], role: "assistant" };
    }

    if (kind === "tool") {
        return { content: [{ output: { type: "text", value: "hit" }, toolCallId, toolName: "search", type: "tool-result" }], role: "tool" };
    }

    return { content: `${kind} ${String(order)}`, role: kind === "user" ? "user" : "assistant" };
};

let harness: ReturnType<typeof lunoraTest>;
let linearId: string;
let branchedId: string;

const rowAt = (threadId: string, index: number) => {
    const kind = TURN[index % TURN.length]!;
    const order = Math.floor(index / TURN.length);

    return {
        message: contentOf(kind, order),
        order,
        status: kind === "answer" && order % 10 === 0 ? "failed" : "success",
        stepOrder: index % TURN.length,
        threadId,
        tool: kind === "call" || kind === "tool",
        userId: OWNER,
        ...(kind === "answer" && { usage: { completionTokens: 1, promptTokens: 2, totalTokens: 3 } }),
    };
};

const seedThread = async (fields: Record<string, unknown>): Promise<{ lastId: string; threadId: string }> => {
    const threadId: string = await harness.run(
        async (ctx: any) => await ctx.db.insert("threads", { model: "m", status: "active", title: "Long", userId: OWNER, ...fields }),
    );
    let lastId = "";

    for (let at = 0; at < ROWS; at += 500) {
        lastId = await harness.run(async (ctx: any) => {
            let id = "";

            for (let index = at; index < Math.min(at + 500, ROWS); index += 1) {
                id = await ctx.db.insert("messages", rowAt(threadId, index));
            }

            return id;
        });
    }

    return { lastId, threadId };
};

beforeAll(async () => {
    registerModule(registry, "agent_threads", { getThreadInternal });
    harness = lunoraTest(schema as never);
    const linear = await seedThread({ isPublic: true, publicAccessToken: TOKEN });
    const branched = await seedThread({});

    linearId = linear.threadId;
    branchedId = branched.threadId;
    await harness.run(async (ctx: any) => await ctx.db.patch("threads", branchedId, { activeLeafMessageId: branched.lastId }));
    await warmGlobalDb(harness);
}, 120_000);

afterAll(() => {
    harness.close();
});

const as = () => harness.withIdentity({ userId: OWNER });

type Page = { continueCursor: string; isDone: boolean; messages?: { _id: string }[]; page: { _id: string; order: number; stepOrder: number }[] };

/** Follows a list to its end and returns every call's rows read, and the rows it returned. */
const pageThrough = async (read: (cursor: string | null) => Promise<Page>, calls = Infinity) => {
    const rowsRead: number[] = [];
    const rows: { _id: string; order: number; stepOrder: number }[] = [];
    let cursor: string | null = null;
    let done = false;

    while (!done && rowsRead.length < calls) {
        const at: string | null = cursor;
        const measured: { cost: DbCost; result: Page } = await measureDb<Page>(async () => await read(at));
        const { cost, result } = measured;

        rowsRead.push(cost.rowsRead);
        rows.push(...((result.messages as typeof rows | undefined) ?? result.page));
        cursor = result.continueCursor;
        done = result.isDone;
    }

    return { done, most: Math.max(...rowsRead), rows };
};

const PAGE = 20;
const FILTERED = { order: "desc", statuses: ["success"] } as const;
const filteredPage = async (cursor: string | null, pageRows: number, extra: Record<string, unknown> = {}): Promise<Page> =>
    await harness.run(
        async (ctx: any) =>
            await ctx.runQuery(listMessagesByThreadIdInternal, { ...FILTERED, paginationOpts: { cursor, numItems: pageRows }, threadId: linearId, ...extra }),
    );

describe("a 10,000-row thread", () => {
    it.each([
        ["linear", () => linearId],
        ["branched", () => branchedId],
    ])("opens and pages back within a page and 20 rows a call (%s)", async (_name, threadId) => {
        const { most, rows } = await pageThrough(
            async (cursor) =>
                (await as().query(getThreadUIMessages as never, { paginationOpts: { cursor, numItems: PAGE }, threadId: threadId() } as never)) as Page,
            20,
        );

        expect(most).toBeLessThanOrEqual(PAGE + 20);
        expect(rows.length).toBeGreaterThan(0);
    });

    it("opens at the newest row, in bounded reads, when the stored leaf is thousands of rows behind", async () => {
        const { cost, result } = await measureDb(
            async () =>
                await harness.run(async (ctx: any) => {
                    const first = await ctx.db.messages.findFirst({ orderBy: [{ order: "asc" }, { stepOrder: "asc" }], where: { threadId: branchedId } });

                    return await resolveLeafRow(ctx, branchedId as never, first._id);
                }),
        );

        expect(result).toMatchObject({ order: ROWS / TURN.length - 1, stepOrder: TURN.length - 1 });
        // A step reads the row below and at most its lookahead.
        expect(cost.rowsRead).toBeLessThanOrEqual(STALE_LEAF_MAX_STEPS * 2 + 10);
    });

    it("opens the thread view's first read within a page and 20 rows, and sums only that page's usage", async () => {
        const { cost, result } = await measureDb(
            async () => (await as().query(getThreadWithData as never, { threadId: linearId } as never)) as { usage: { totalTokens: number } },
        );

        expect(cost.rowsRead).toBeLessThanOrEqual(10 + 20);
        // Rows 9,990 to 9,999 hold the answers at 9,991, 9,995 and 9,999.
        expect(result.usage.totalTokens).toBe(9);
    });

    it("adds older usage a page at a time, and reads only what is new once a row was counted", async () => {
        const { cost, result } = await measureDb(
            async () =>
                (await as().query(getThreadUsage as never, { threadId: linearId } as never)) as {
                    continueCursor: string;
                    isDone: boolean;
                    newestMessageId: string;
                    totalTokens: number;
                },
        );

        expect(cost.rowsRead).toBeLessThanOrEqual(100 + 20);
        expect(result).toMatchObject({ isDone: false, totalTokens: 75 });

        const again = (await as().query(getThreadUsage as never, { stopAtMessageId: result.newestMessageId, threadId: linearId } as never)) as object;

        expect(again).toMatchObject({ isDone: true, reachedCounted: true, totalTokens: 0 });
    });

    it("exports every row once, a page a call, and reports done only after the last page", async () => {
        const { done, most, rows } = await pageThrough(
            async (cursor) => (await as().query(getThreadExportPage as never, { cursor: cursor ?? undefined, threadId: linearId } as never)) as Page,
        );

        expect(done).toBe(true);
        expect(most).toBeLessThanOrEqual(100 + 20);
        expect(rows).toHaveLength(ROWS);
        expect(new Set(rows.map((row) => row._id)).size).toBe(ROWS);
    });

    it("reads the public share page within its rows and a constant", async () => {
        const { cost } = await measureDb(async () => await harness.run(async (ctx: any) => await ctx.runQuery(readPublicThread, { publicAccessToken: TOKEN })));

        expect(cost.rowsRead).toBeLessThanOrEqual(200 + 70);
    });

    it("pages a status filter to the end by cursor, every matching row once and newest first", async () => {
        const { done, most, rows } = await pageThrough(async (cursor) => await filteredPage(cursor, 100));

        expect(done).toBe(true);
        expect(most).toBeLessThanOrEqual(100 + 50);
        expect(rows).toHaveLength(ROWS - ROWS / TURN.length / 10);
        expect(rows).toStrictEqual(rows.toSorted((a, b) => b.order - a.order || b.stepOrder - a.stepOrder));
        expect(new Set(rows.map((row) => row._id)).size).toBe(rows.length);
    });

    it("bounds the six-stream read: two statuses, both tool flags", async () => {
        const { cost, result } = await measureDb(async () => await filteredPage(null, 100, { statuses: ["success", "failed"] }));

        expect(result.page).toHaveLength(100);
        expect(cost.rowsRead).toBeLessThanOrEqual(100 + 60);
    });

    it("returns the newest rows of a filtered list, not the oldest kind first", async () => {
        const { page } = await filteredPage(null, 6);

        expect(page.map((row) => [row.order, row.stepOrder])).toStrictEqual([
            [2499, 3],
            [2499, 2],
            [2499, 1],
            [2499, 0],
            [2498, 3],
            [2498, 2],
        ]);
    });

    it("caps what a caller asking for the whole thread gets, and says there is more", async () => {
        const { cost, result } = await measureDb(async () => await filteredPage(null, 1_000_000, { statuses: undefined }));

        expect(result.page).toHaveLength(MESSAGE_PAGE_MAX_ROWS);
        expect(result.isDone).toBe(false);
        expect(cost.rowsRead).toBeLessThanOrEqual(MESSAGE_PAGE_MAX_ROWS + 20);
    });

    it("finds a run's context path no further back than its window", async () => {
        const prompt = await harness.run(
            async (ctx: any) => await ctx.db.messages.findFirst({ orderBy: [{ order: "desc" }, { stepOrder: "asc" }], where: { threadId: branchedId } }),
        );
        const { cost, result } = await measureDb(
            async () =>
                await harness.run(
                    async (ctx: any) =>
                        (await ctx.runQuery(getContextPathIds, { promptMessageId: prompt._id, threadId: branchedId, window: { rows: 100 } })) as string[],
                ),
        );

        // 100 successful rows and the failed ones between them.
        expect(result.length).toBeGreaterThanOrEqual(100);
        expect(cost.rowsRead).toBeLessThanOrEqual(100 + 20);
    });
});
