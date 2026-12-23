/**
 * The lead's wait: it ends on results, an approval, its timeout or a stop, and a result it took over is never posted
 * as a message too — while one it did not save still is.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { addMessagesHandler } from "../agent/messages";
import { waitForSubAgentsTool } from "../chat/tools/wait-for-sub-agents";
import schema from "../schema";
import { postRunResult } from "./functions";
import { WAIT_FOR_SUB_AGENTS_TOOL_NAME } from "./logic";

type Harness = ReturnType<typeof lunoraTest>;

let harness: Harness;
let userId: string;
let threadId: string;

const insert = async (table: string, row: Record<string, unknown>) => (await harness.run(async (ctx: any) => await ctx.db.insert(table, row))) as string;

const insertRun = async (fields: Record<string, unknown> = {}) =>
    await insert("subAgentRuns", {
        createdAt: Date.now(),
        depth: 1,
        parentThreadId: threadId,
        result: "The answer is 42.",
        status: "succeeded",
        task: "Research",
        toolCallId: "call-1",
        updatedAt: Date.now(),
        userId,
        ...fields,
    });

/** The step that stores what the wait returned. */
const saveWaitResult = async (runId: string, status?: "failed") =>
    await harness.run(async (ctx: any) => {
        await addMessagesHandler(ctx, {
            messages: [
                {
                    message: {
                        content: [
                            {
                                output: { type: "json", value: { runs: [{ handedOver: true, runId, status: "succeeded" }], status: "done" } },
                                toolCallId: "wait-1",
                                toolName: WAIT_FOR_SUB_AGENTS_TOOL_NAME,
                                type: "tool-result",
                            },
                        ],
                        role: "tool",
                    },
                    status: status ?? "success",
                },
            ],
            threadId: threadId as never,
            userId,
        });
    });

const post = async (runId: string) => await harness.run(async (ctx: any) => await postRunResult(ctx, runId as never, 0));

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    userId = await insert("user", { createdAt: 0, email: "u@example.com", emailVerified: true, name: "U", updatedAt: 0 });
    threadId = await insert("threads", { status: "active", title: "T", userId });
});

afterEach(() => {
    vi.useRealTimers();
    harness.close();
});

describe("a waited result", () => {
    it("is not posted once the wait's answer is saved", async () => {
        const runId = await insertRun();

        await saveWaitResult(runId);

        await expect(post(runId)).resolves.toBe(false);
    });

    it("is posted as usual when the step that holds it failed", async () => {
        const runId = await insertRun();

        await saveWaitResult(runId, "failed");

        await expect(post(runId)).resolves.toBe(true);
    });
});

describe("waitForSubAgents", () => {
    const readings = (...states: Record<string, unknown>[][]) => {
        let at = 0;

        return vi.fn(async () => {
            const state = states[Math.min(at, states.length - 1)];

            at += 1;

            return state;
        });
    };

    const wait = async (runQuery: ReturnType<typeof readings>, { signal, timeoutSeconds = 10 }: { signal?: AbortSignal; timeoutSeconds?: number } = {}) => {
        const tool = waitForSubAgentsTool(Date.now() + 60_000) as any;

        tool.ctx = { runQuery, threadId: "t1", userId: "u1" };

        const result = tool.execute({ runIds: ["r1", "r2"], timeoutSeconds }, { abortSignal: signal, messages: [], toolCallId: "wait-1" });

        await vi.advanceTimersByTimeAsync(timeoutSeconds * 1000);

        return await result;
    };

    beforeEach(() => {
        vi.useFakeTimers();
    });

    const running = { runId: "r1", status: "running" };
    const done = { result: "ok", runId: "r1", status: "succeeded" };
    const other = { result: "ok", runId: "r2", status: "succeeded" };

    it("waits until every run ended and takes their results over", async () => {
        await expect(wait(readings([running, other], [done, other]))).resolves.toMatchObject({
            runs: [{ handedOver: true }, { handedOver: true }],
            status: "done",
        });
    });

    it("leaves a run that is still going at the timeout to post itself", async () => {
        const output = await wait(readings([running, other]));

        expect(output.status).toBe("timed_out");
        expect(output.runs[0]).not.toHaveProperty("handedOver");
        expect(output.runs[1]).toHaveProperty("handedOver", true);
    });

    it("returns at once when a child waits on the person, though another still runs", async () => {
        const runQuery = readings([running, { runId: "r2", status: "awaiting" }]);

        await expect(wait(runQuery)).resolves.toMatchObject({ status: "needs_approval" });
        expect(runQuery).toHaveBeenCalledOnce();
    });

    it("takes nothing over when the reply is stopped", async () => {
        const output = await wait(readings([running, other]), { signal: AbortSignal.abort() });

        expect(output.status).toBe("stopped");
        expect(output.runs[1]).not.toHaveProperty("handedOver");
    });
});
