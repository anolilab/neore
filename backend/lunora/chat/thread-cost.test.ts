/** What a chat and the sub-agents it handed work to cost, by model, read by the owner alone. */
import { lunoraTest } from "@lunora/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { GATEWAY_COST_METADATA_KEY } from "../agent/message-cost";
import schema from "../schema";
import { getThreadModelUsage, listDelegatedThreads } from "./thread-cost";

vi.mock("../lib/audit-triggers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/audit-triggers")>()),
        auditTriggersFor: () => {
            return {};
        },
    };
});

const cost = (costMicrodollars: number, overrides: object = {}) => {
    return { providerMetadata: { [GATEWAY_COST_METADATA_KEY]: { byok: false, costMicrodollars, pricingAvailable: true, ...overrides } } };
};

let t: any;
let owner: string;
let other: string;

const insert = async (table: string, row: object): Promise<string> => await t.run(async (ctx: any) => await ctx.db.insert(table, row));
const insertThread = async (row: object = {}) => await insert("threads", { status: "active", userId: owner, ...row });
const insertMessage = async (threadId: string, order: number, row: object) =>
    await insert("messages", { message: { content: "x", role: "assistant" }, order, status: "success", stepOrder: 0, threadId, tool: false, ...row });
const insertRun = async (parentThreadId: string, childThreadId: string, status = "succeeded") =>
    await insert("subAgentRuns", { childThreadId, createdAt: 1, depth: 1, parentThreadId, status, task: "Look it up", updatedAt: 1, userId: owner });
const as = (userId: string) => t.withIdentity({ userId });
const pageOf = async (threadId: string, cursor?: string) =>
    await as(owner).query(getThreadModelUsage as never, { threadId, ...(cursor !== undefined && { cursor }) } as never);
const delegatedOf = async (threadId: string) => await as(owner).query(listDelegatedThreads as never, { threadId } as never);

beforeEach(async () => {
    t = lunoraTest(schema, {});

    const user = async (email: string) => await insert("user", { createdAt: 1, email, emailVerified: true, name: email, updatedAt: 1 });

    owner = await user("ada@example.com");
    other = await user("eve@example.com");
});

describe("getThreadModelUsage", () => {
    it("sums a chat's steps by model, and counts the ones without a full price", async () => {
        const threadId = await insertThread();

        await insertMessage(threadId, 0, { message: { content: "hi", role: "user" } });
        await insertMessage(threadId, 1, { ...cost(100), model: "big", usage: { completionTokens: 5, promptTokens: 10, totalTokens: 15 } });
        await insertMessage(threadId, 2, { ...cost(50, { byok: true }), model: "big", usage: { completionTokens: 1, promptTokens: 2, totalTokens: 3 } });
        await insertMessage(threadId, 3, { model: "small", usage: { completionTokens: 4, promptTokens: 4, totalTokens: 8 } });

        expect(await pageOf(threadId)).toEqual({
            models: [
                { byok: true, costMicrodollars: 150, inputTokens: 12, model: "big", outputTokens: 6, unpricedSteps: 0 },
                { byok: false, costMicrodollars: 0, inputTokens: 4, model: "small", outputTokens: 4, unpricedSteps: 1 },
            ],
        });
    });

    it("reads a long chat to its end over its pages", async () => {
        const threadId = await insertThread();

        for (let order = 0; order < 230; order += 1) {
            await insertMessage(threadId, order, { ...cost(1), model: "big" });
        }

        const first: any = await pageOf(threadId);
        const second: any = await pageOf(threadId, first.cursor);

        expect(first.models[0].costMicrodollars + second.models[0].costMicrodollars).toBe(230);
        expect(second.cursor).toBeUndefined();
    });

    it("refuses anyone but the owner, and a locked or deleted chat", async () => {
        const threadId = await insertThread();
        const locked = await insertThread({ lockedAt: 1 });
        const deleted = await insertThread({ deleted: true });

        await expect(as(other).query(getThreadModelUsage as never, { threadId } as never)).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(pageOf(locked)).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(pageOf(deleted)).rejects.toMatchObject({ code: "NOT_FOUND" });
    });
});

describe("listDelegatedThreads", () => {
    it("names each sub-agent's thread once, two levels down, whatever its run came to", async () => {
        const lead = await insertThread();
        const worker = await insertThread();
        const failed = await insertThread();
        const nested = await insertThread();

        await insertRun(lead, worker);
        await insertRun(lead, worker, "running");
        await insertRun(lead, failed, "failed");
        await insertRun(worker, nested);

        const { threads, ...rest }: any = await delegatedOf(lead);

        expect(new Set(threads)).toEqual(new Set([failed, nested, worker]));
        expect(threads).toHaveLength(3);
        expect(rest).toEqual({ truncated: false, unread: 0 });
    });

    it("counts, but does not name, one that is locked, deleted, someone else's or run on a paired computer", async () => {
        const lead = await insertThread();

        for (const row of [{ lockedAt: 1 }, { deleted: true }, { userId: other }, { runner: "host" }]) {
            await insertRun(lead, await insertThread(row));
        }

        expect(await delegatedOf(lead)).toEqual({ threads: [], truncated: false, unread: 4 });
    });

    it("says when a chat started more runs than one read takes", async () => {
        const lead = await insertThread();

        for (let index = 0; index < 101; index += 1) {
            await insertRun(lead, await insertThread());
        }

        expect(await delegatedOf(lead)).toMatchObject({ truncated: true });
    });

    it("refuses anyone but the owner", async () => {
        const lead = await insertThread();

        await expect(as(other).query(listDelegatedThreads as never, { threadId: lead } as never)).rejects.toMatchObject({ code: "NOT_FOUND" });
    });
});
