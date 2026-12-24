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
import { readWaitedRuns } from "./waits";
import { SUB_AGENT_POST_MAX_ATTEMPTS, WAIT_FOR_SUB_AGENTS_MAX_WAITING, WAIT_FOR_SUB_AGENTS_TOOL_NAME } from "./logic";
import { acquireWaitSlot, releaseWaitSlot } from "./wait-slots";

const places = vi.hoisted(() => {
    return { call: vi.fn() };
});

vi.mock("../lib/cross-shard", () => {
    return { callOnShard: places.call };
});

const ASKING_A_QUESTION = /asking the user a question/u;
const NOT_YOURSELF = /do not answer it yourself/iu;
const APPROVE = /approve/iu;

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

const insertStream = async (fields: Record<string, unknown>) =>
    await insert("persistentStreams", {
        expiresAt: Date.now() + 60_000,
        messageId: "m1",
        streamingConfig: { contentType: "text", model: "m" },
        threadId,
        userId,
        ...fields,
    });

const run = async (runId: string) => await harness.run(async (ctx: any) => await ctx.db.get("subAgentRuns", runId));

/** The step that stores what the wait returned to the reply `replyKey`. */
const saveWaitResult = async (runId: string, replyKey: string, status?: "failed") =>
    await harness.run(async (ctx: any) => {
        await addMessagesHandler(ctx, {
            messages: [
                {
                    message: {
                        content: [
                            {
                                output: { type: "json", value: { replyKey, runs: [{ handedOver: true, runId, status: "succeeded" }], status: "done" } },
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

const post = async (runId: string, attempt = 0) => await harness.run(async (ctx: any) => await postRunResult(ctx, runId as never, attempt));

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
    const messages = async () => await harness.run(async (ctx: any) => await ctx.db.query("messages").collect());
    const posted = async () => {
        const rows = await messages();

        return rows.filter((row: any) => row.message.role === "assistant").length;
    };

    /** The reply that takes the result, with its stream as it ended. */
    const takeInto = async (stream: Record<string, unknown>) => {
        const runId = await insertRun();
        const replyKey = await insertStream(stream);

        await saveWaitResult(runId, replyKey);

        return runId;
    };

    it("is not posted when the reply that took it ends well", async () => {
        const runId = await takeInto({ status: "done" });

        await expect(post(runId)).resolves.toBe(false);
        await expect(run(runId)).resolves.toHaveProperty("resultTakenAt");
        await expect(posted()).resolves.toBe(0);
    });

    it.each([
        ["was stopped", { status: "done", stoppedAt: 1 }],
        ["failed", { runFailed: true, status: "done" }],
        ["errored", { status: "error" }],
        ["timed out", { status: "timeout" }],
    ])("is posted, once, when that reply %s", async (_how, stream) => {
        const runId = await takeInto(stream);

        await expect(post(runId)).resolves.toBe(true);
        await expect(post(runId)).resolves.toBe(false);
        await expect(posted()).resolves.toBe(1);
    });

    it("is neither delivered nor posted while the lead is paused, and settles when the pause ends", async () => {
        const runId = await takeInto({ status: "done" });
        const paused = await insertStream({ pauseHeld: true, status: "streaming" });

        // Held: the look at the reply that took it waits for the pause, however many looks have passed.
        await expect(post(runId, SUB_AGENT_POST_MAX_ATTEMPTS)).resolves.toBe(false);
        await expect(run(runId)).resolves.not.toHaveProperty("resultTakenAt");
        await expect(posted()).resolves.toBe(0);

        await harness.run(async (ctx: any) => await ctx.db.patch("persistentStreams", paused, { pauseHeld: null, status: "done" }));

        await expect(post(runId)).resolves.toBe(false);
        await expect(run(runId)).resolves.toHaveProperty("resultTakenAt");
    });

    it("is neither posted nor delivered while that reply is live, however often it was checked", async () => {
        const runId = await takeInto({ status: "streaming" });

        await expect(post(runId, SUB_AGENT_POST_MAX_ATTEMPTS)).resolves.toBe(false);
        await expect(run(runId)).resolves.not.toHaveProperty("resultTakenAt");
    });

    it("follows the reply into its continuation after an approval", async () => {
        const runId = await insertRun();
        const replyKey = await insertStream({ status: "done" });

        await saveWaitResult(runId, replyKey);

        const continuation = await insertStream({ status: "done", stoppedAt: 1 });

        await insert("toolApprovalRuns", {
            approvalId: "a1",
            config: {
                autoMediaEnrichment: false,
                instructions: "",
                mcpServerNames: [],
                model: "m",
                replyKey,
                researchDepth: "balanced",
                searchMode: "chat",
                shouldAutoContinue: false,
                toolNames: [],
                toolPermissionKeys: {},
            },
            createdAt: Date.now(),
            status: "approved",
            streamId: continuation,
            threadId,
            userId,
        });

        await expect(post(runId)).resolves.toBe(true);
    });

    it("is posted as usual when the step that holds it failed", async () => {
        const runId = await insertRun();

        await saveWaitResult(runId, await insertStream({ status: "done" }), "failed");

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

    const wait = async (
        runQuery: ReturnType<typeof readings>,
        { budgetMs = 60_000, signal, timeoutSeconds = 10 }: { budgetMs?: number; signal?: AbortSignal; timeoutSeconds?: number } = {},
    ) => {
        const tool = waitForSubAgentsTool(Date.now() + budgetMs) as any;

        tool.ctx = { runQuery, threadId: "t1", userId: "u1" };

        const result = tool.execute({ runIds: ["r1", "r2"], timeoutSeconds }, { abortSignal: signal, messages: [], toolCallId: "wait-1" });

        await vi.advanceTimersByTimeAsync(timeoutSeconds * 1000);

        return await result;
    };

    /** A free place: taken, then released. */
    const free = () => places.call.mockReset().mockResolvedValueOnce({ claimedAt: 1, slot: 0, userClaimedAt: 1 }).mockResolvedValue(null);

    beforeEach(() => {
        vi.useFakeTimers();
        free();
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

    it("returns at once when a child asks the person a question, naming it one, without taking a place", async () => {
        const runQuery = readings([{ needs: "question", runId: "r1", status: "awaiting" }, other]);
        const output = await wait(runQuery);

        expect(output).toMatchObject({ runs: [{ runId: "r1" }, { handedOver: true, runId: "r2" }], status: "needs_answer" });
        expect(output.runs[0]).not.toHaveProperty("handedOver");
        // The lead is told it is a question for the user to answer, never to answer or guess, and not to wait for it again.
        expect(output.message).toMatch(ASKING_A_QUESTION);
        expect(output.message).toMatch(NOT_YOURSELF);
        expect(output.message).not.toMatch(APPROVE);
        expect(runQuery).toHaveBeenCalledOnce();
        expect(places.call).not.toHaveBeenCalled();
    });

    it("keeps calling it an approval when a question waits beside an approval, or the need is not stated", async () => {
        const question = { needs: "question", runId: "r1", status: "awaiting" };

        await expect(wait(readings([question, { needs: "approval", runId: "r2", status: "awaiting" }]))).resolves.toMatchObject({ status: "needs_approval" });
        await expect(wait(readings([question, { runId: "r2", status: "awaiting" }]))).resolves.toMatchObject({ status: "needs_approval" });
        await expect(wait(readings([{ needs: "approval", runId: "r1", status: "awaiting" }, other]))).resolves.toMatchObject({ status: "needs_approval" });
    });

    it("takes nothing over when the reply is stopped", async () => {
        const output = await wait(readings([running, other]), { signal: AbortSignal.abort() });

        expect(output.status).toBe("stopped");
        expect(output.runs[1]).not.toHaveProperty("handedOver");
    });

    it("does not wait without a free place, and still hands over what already ended", async () => {
        places.call.mockReset().mockResolvedValue(null);
        const runQuery = readings([running, other]);
        const output = await wait(runQuery);

        expect(output.status).toBe("busy");
        expect(output.runs[1]).toHaveProperty("handedOver", true);
        expect(runQuery).toHaveBeenCalledOnce();
    });

    it("says so when the reply has no waiting time left, without taking a place", async () => {
        await expect(wait(readings([running, other]), { budgetMs: 0 })).resolves.toMatchObject({ status: "no_time_left" });
        expect(places.call).not.toHaveBeenCalled();
    });

    it("ends a wait in flight when the person asks the reply to pause, hands over what ended, and gives its place back", async () => {
        // No pause asked at the first look, one asked by the second.
        let pauseChecks = 0;
        const runQuery = vi.fn(async (_reference: unknown, args: Record<string, unknown>) => {
            if (!("streamId" in args)) {
                return [running, other];
            }

            pauseChecks += 1;

            return pauseChecks > 1;
        });
        const tool = waitForSubAgentsTool(Date.now() + 60_000) as any;

        tool.ctx = { replyKey: "stream-1", runQuery, threadId: "t1", userId: "u1" };

        const result = tool.execute({ runIds: ["r1", "r2"], timeoutSeconds: 60 }, { messages: [], toolCallId: "wait-1" });

        await vi.advanceTimersByTimeAsync(5000);

        await expect(result).resolves.toMatchObject({ runs: [{ runId: "r1" }, { handedOver: true, runId: "r2" }], status: "paused" });
        expect(places.call).toHaveBeenCalledTimes(2);
    });

    it("gives its place back when the wait fails", async () => {
        const runQuery = vi.fn().mockResolvedValueOnce([running, other]).mockRejectedValue(new Error("read failed"));
        const tool = waitForSubAgentsTool(Date.now() + 60_000) as any;

        tool.ctx = { runQuery, threadId: "t1", userId: "u1" };

        await expect(tool.execute({ runIds: ["r1"] }, { messages: [], toolCallId: "wait-1" })).rejects.toThrow("read failed");
        expect(places.call).toHaveBeenCalledTimes(2);
    });
});

describe("waiting places", () => {
    const acquire = async (user: string) => await harness.run(async (ctx: any) => await ctx.runMutation(acquireWaitSlot, { ttlMs: 60_000, userId: user }));

    it("gives one to a user, a few to everyone, and frees them on release or lapse", async () => {
        vi.useFakeTimers();

        const first = (await acquire("u0")) as { claimedAt: number; slot: number; userClaimedAt: number };

        await expect(acquire("u0")).resolves.toBeNull();

        for (let index = 1; index < WAIT_FOR_SUB_AGENTS_MAX_WAITING; index += 1) {
            await expect(acquire(`u${String(index)}`)).resolves.not.toBeNull();
        }

        await expect(acquire("late")).resolves.toBeNull();
        await harness.run(async (ctx: any) => await ctx.runMutation(releaseWaitSlot, { ...first, userId: "u0" }));
        await expect(acquire("late")).resolves.toMatchObject({ slot: first.slot });

        // A wait that died released nothing: its place lapses.
        vi.advanceTimersByTime(60_001);
        await expect(acquire("u0")).resolves.not.toBeNull();
    });
});

describe("readWaitedRuns for a child that waits on its owner", () => {
    const CONFIG = (subAgentRunId: string) => {
        return {
            autoMediaEnrichment: false,
            instructions: "system prompt",
            mcpServerNames: [],
            model: "test-model",
            researchDepth: "balanced" as const,
            searchMode: "web",
            shouldAutoContinue: true,
            subAgentRunId,
            toolNames: ["askUser"],
            toolPermissionKeys: {},
        };
    };

    /** A one-shot run `awaiting` with the requests its child's step saved: `calls` are `{ approvalId, label?, toolName }`. */
    const waitingChild = async (calls: { approvalId: string; label?: boolean; toolName: string }[]) => {
        const childId = await insert("threads", { status: "active", title: "Sub-agent", userId });
        const runId = await insertRun({ childThreadId: childId, result: undefined, status: "awaiting" });

        await insert("messages", {
            message: {
                content: calls.flatMap(({ approvalId, label, toolName }) => [
                    {
                        input: { question: "Which one?" },
                        ...(label && { providerOptions: { neore: { mcpServerName: "Files", mcpToolName: toolName } } }),
                        toolCallId: `call-${approvalId}`,
                        toolName,
                        type: "tool-call",
                    },
                    { approvalId, toolCallId: `call-${approvalId}`, type: "tool-approval-request" },
                ]),
                role: "assistant",
            },
            order: 1,
            status: "success",
            stepOrder: 0,
            threadId: childId,
            tool: true,
            userId,
        });

        for (const { approvalId } of calls) {
            await insert("toolApprovalRuns", { approvalId, config: CONFIG(runId), createdAt: Date.now(), status: "pending", threadId: childId, userId });
        }

        return runId;
    };

    const read = async (runIds: string[]) =>
        (await harness.action(async (ctx: any) => await ctx.runQuery(readWaitedRuns, { parentThreadId: threadId, runIds, userId }))) as any[];

    it("says a question, an approval, or an approval when both wait, and never calls an MCP tool named askUser a question", async () => {
        const question = await waitingChild([{ approvalId: "a-question", toolName: "askUser" }]);
        const approval = await waitingChild([{ approvalId: "a-tool", toolName: "mcp_Files__delete" }]);
        const both = await waitingChild([
            { approvalId: "b-question", toolName: "askUser" },
            { approvalId: "b-tool", toolName: "mcp_Files__delete" },
        ]);
        const namedAlike = await waitingChild([{ approvalId: "c-mcp", label: true, toolName: "askUser" }]);

        expect(await read([question, approval, both, namedAlike])).toStrictEqual([
            { needs: "question", runId: question, status: "awaiting" },
            { needs: "approval", runId: approval, status: "awaiting" },
            { needs: "approval", runId: both, status: "awaiting" },
            { needs: "approval", runId: namedAlike, status: "awaiting" },
        ]);
    });

    it("says nothing of a need for a run that is working or has ended", async () => {
        const working = await insertRun({ result: undefined, status: "running" });
        const ended = await insertRun();

        expect(await read([working, ended])).toStrictEqual([
            { runId: working, status: "running" },
            { result: "The answer is 42.", runId: ended, status: "succeeded" },
        ]);
    });
});
