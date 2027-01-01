/**
 * What the four-hour reminder reads to classify one pause: the latest turn once, however many requests the pause holds.
 * The behaviour itself is pinned in `approval-reminder.test.ts`; the read counts live here, outside the quarantined project, so a retry cannot hide a regression.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { measureDb } from "../../../test/db-cost";
import { runInShard } from "../../lib/shard-context";
import schema from "../../schema";
import { ASK_USER_TOOL_NAME } from "../tools/ask-user-constants";
import { REQUEST_SECRET_TOOL_NAME } from "../tools/request-secret-constants";
import { APPROVAL_REMINDER_AFTER_MS, remindPendingApprovals } from "./approval-reminder";

const CONFIG = {
    autoMediaEnrichment: false,
    mcpServerNames: [],
    model: "test-model",
    researchDepth: "balanced" as const,
    searchMode: "chat",
    shouldAutoContinue: false,
    toolNames: [],
};

const NOW = 1_800_000_000_000;
const DUE = NOW - APPROVAL_REMINDER_AFTER_MS - 30 * 60 * 1000;

let harness: ReturnType<typeof lunoraTest>;
let threadId = "";

const insertRun = async (approvalId: string, createdAt: number) =>
    await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("toolApprovalRuns", { approvalId, config: CONFIG, createdAt, pauseId: "pause-1", status: "pending", threadId, userId: "u1" }),
    );

const insertMessage = async (order: number, message: unknown) =>
    await harness.run(
        async (ctx: any) => await ctx.db.insert("messages", { message, order, status: "success", stepOrder: 0, threadId, tool: false, userId: "u1" }),
    );

/** One assistant turn that asks for every request of `asked`, in order: `[approvalId, toolName]`. */
const askAll = async (asked: ReadonlyArray<readonly [string, string]>) => {
    await insertMessage(0, { content: "go", role: "user" });
    await insertMessage(1, {
        content: asked.flatMap(([approvalId, toolName]) => [
            { input: {}, toolCallId: `call-${approvalId}`, toolName, type: "tool-call" },
            { approvalId, toolCallId: `call-${approvalId}`, type: "tool-approval-request" },
        ]),
        role: "assistant",
    });
};

const sweep = async () => await harness.run(async (ctx: any) => await runInShard("u1", () => remindPendingApprovals(ctx, NOW)));

const approvalPushes = async () => {
    const rows = (await harness.run(async (ctx: any) => await ctx.db.query("notifications").collect())) as { approvalId?: string; type: string }[];

    return rows.filter((row) => row.type === "tool_approval");
};

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    threadId = (await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "Owner thread", userId: "u1" }))) as string;
});

afterEach(() => {
    harness.close();
});

describe("what the reminder reads for a pause", () => {
    it("reads the latest turn once for five requests, and pushes the first approval the turn still holds", async () => {
        // `stale` is not in the turn, `q` is a question, `secret` a secret request: only `a1` is actionable, `a2` follows it.
        await askAll([
            ["q", ASK_USER_TOOL_NAME],
            ["secret", REQUEST_SECRET_TOOL_NAME],
            ["a1", "webSearch"],
            ["a2", "webSearch"],
        ]);

        for (const [index, approvalId] of ["stale", "q", "secret", "a1", "a2"].entries()) {
            await insertRun(approvalId, DUE + index);
        }

        const { cost, result } = await measureDb(sweep);

        expect(result).toBe(5);

        const pushes = await approvalPushes();

        expect(pushes).toHaveLength(1);
        expect(pushes[0]?.approvalId).toBe("a1");

        // One read of the latest turn's window, not one per request. By-id reads ("get probe") are the pause's thread, the thread once more while the
        // notification is written, and the rows the sweep patches: none per request.
        expect({ messages: cost.byTable.messages, reads: cost.byTable["(get probe)"] }, JSON.stringify(cost.byTable)).toStrictEqual({ messages: 1, reads: 7 });
    });

    it("reads nothing of the thread's messages for a pause of a deleted thread", async () => {
        await askAll([["a1", "webSearch"]]);
        await insertRun("a1", DUE);
        await insertRun("a2", DUE);
        await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { deleted: true }));

        const { cost } = await measureDb(sweep);

        expect({ messages: cost.byTable.messages, reads: cost.byTable["(get probe)"] }, JSON.stringify(cost.byTable)).toStrictEqual({
            messages: undefined,
            reads: 3,
        });
        expect(await approvalPushes()).toHaveLength(0);
    });
});
