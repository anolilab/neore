/**
 * A sub-agent child of a task that paused is answered: its continuation is rebuilt from the snapshot, and what it delegates
 * next must still count toward the task's one-waiting-child limit. The approved call here is the child's delegation, which
 * reads the chain from its tool context as `delegateToSubAgent` does; admission is the real one.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../../schema";
import { admitSubAgentRun } from "../../sub-agents/functions";
import { buildAgentTools } from "./agent-tools";
import getAgent from "./get-agent";
import { resumeApprovedRun } from "./agent-run";

vi.mock("./get-agent", () => {
    return { default: vi.fn() };
});
vi.mock("./agent-tools", () => {
    return { buildAgentTools: vi.fn() };
});

const TOOL = "delegateToSubAgent";
const CHAIN_WAITS = /this task started earlier is still waiting/u;

type Harness = ReturnType<typeof lunoraTest>;

let harness: Harness;
let userId: string;
let delegated: unknown;
/** The reply key the approved call's tool context carried. */
let toolReplyKey: string | undefined;

const insertThread = async () => (await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "T", userId }))) as string;

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    userId = (await harness.run(
        async (ctx: any) => await ctx.db.insert("user", { createdAt: 0, email: "u@example.com", emailVerified: true, name: "U", updatedAt: 0 }),
    )) as string;

    // Another child of the same task, started by an earlier round in a thread of its own, waits for the owner.
    const earlierRound = await insertThread();

    await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("subAgentRuns", {
                chainSource: "task:t1",
                createdAt: 0,
                depth: 1,
                parentThreadId: earlierRound,
                status: "awaiting",
                task: "Earlier",
                updatedAt: 0,
                userId,
            }),
    );

    vi.mocked(buildAgentTools).mockResolvedValue({
        autoApprovals: {},
        mcpClients: [],
        mcpLabels: {},
        mcpServerNames: [],
        mcpToolFingerprints: {},
        mcpToolOrigins: {},
        permissionKeys: {},
        repeatable: [],
        requiresApproval: [],
        tools: { [TOOL]: { execute: vi.fn() } as never },
    });

    const childThread = await insertThread();

    // The approved delegation: admitted with the chain its tool context carries.
    vi.mocked(getAgent).mockResolvedValue({
        approveToolCall: vi.fn(async (toolCtx: { chainSource?: string; replyKey?: string }) => {
            toolReplyKey = toolCtx.replyKey;
            delegated = await harness.run(
                async (ctx: any) =>
                    await admitSubAgentRun(ctx, {
                        ...(toolCtx.chainSource !== undefined && { chainSource: toolCtx.chainSource }),
                        parentThreadId: childThread,
                        task: "Nested",
                        toolCallId: "call-nested",
                        userId,
                    }),
            );

            throw new Error("stop");
        }),
        options: {},
    } as never);
});

afterEach(() => {
    harness.close();
});

const resume = async (chainSource: string | undefined) =>
    await resumeApprovedRun(
        {
            runQuery: vi.fn(async () => {
                return { toolName: TOOL };
            }),
        } as never,
        {
            approvalId: "approval-1",
            approved: true,
            config: {
                autoMediaEnrichment: false,
                ...(chainSource !== undefined && { chainSource }),
                mcpServerNames: [],
                model: "gpt-4o",
                researchDepth: "balanced",
                searchMode: "chat",
                shouldAutoContinue: false,
                stepsLeft: 5,
                subAgentRunId: "run-1",
                toolNames: [TOOL],
            } as never,
            streamId: "stream-1",
            threadId: "thread-1",
            userId,
        },
    ).catch(() => undefined);

describe("a resumed sub-agent child's tools", () => {
    it("are rebuilt under its chain's bot's mode", async () => {
        await resumeApprovedRun(
            {
                // The bot-mode read names only the thread and its owner; every other read here is the approval's.
                runQuery: vi.fn(async (_reference: unknown, args: Record<string, unknown>) =>
                    JSON.stringify(Object.keys(args)) === `["threadId","userId"]` ? "supervised" : { toolName: TOOL },
                ),
            } as never,
            {
                approvalId: "approval-1",
                approved: true,
                config: { mcpServerNames: [], model: "gpt-4o", searchMode: "chat", stepsLeft: 5, subAgentRunId: "run-1", toolNames: [TOOL] } as never,
                streamId: "stream-1",
                threadId: "thread-1",
                userId,
            },
        ).catch(() => undefined);

        expect(vi.mocked(buildAgentTools).mock.lastCall?.[1]).toMatchObject({ headless: true, unattendedMode: "supervised" });
    });
});

describe("a resumed sub-agent child of a supervised chat", () => {
    const resumeUnder = async (leadMode: () => unknown) => {
        const runQuery = vi.fn(async (reference: unknown, args: Record<string, unknown>) => {
            if ((reference as { __lunoraRef?: string }).__lunoraRef === "chat_tool_permissions:getThreadPermissionMode") {
                expect(args).toStrictEqual({ threadId: "thread-1", userId });

                return leadMode();
            }

            return JSON.stringify(Object.keys(args)) === `["threadId","userId"]` ? null : { toolName: TOOL };
        });

        await resumeApprovedRun({ runQuery } as never, {
            approvalId: "approval-1",
            approved: true,
            config: { mcpServerNames: [], model: "gpt-4o", searchMode: "chat", stepsLeft: 5, subAgentRunId: "run-1", toolNames: [TOOL] } as never,
            streamId: "stream-1",
            threadId: "thread-1",
            userId,
        }).catch(() => undefined);

        return vi.mocked(buildAgentTools).mock.lastCall?.[1];
    };

    it("still asks, also when that chat's mode cannot be read", async () => {
        expect(
            await resumeUnder(() => {
                return { ceiling: null, mode: "supervised" };
            }),
        ).toMatchObject({ headless: true, unattendedMode: "supervised" });
        expect(
            await resumeUnder(() => {
                throw new Error("unavailable");
            }),
        ).toMatchObject({ unattendedMode: "supervised" });
    });

    it("keeps its own rules under a chat that is not", async () => {
        expect(
            await resumeUnder(() => {
                return { ceiling: null, mode: "full" };
            }),
        ).not.toHaveProperty("unattendedMode");
    });
});

describe("a resumed sub-agent child's servers", () => {
    it("are narrowed by its chain's task, as before the pause", async () => {
        await resume("task:t1");

        expect(vi.mocked(buildAgentTools).mock.lastCall?.[1]).toMatchObject({ chainSource: "task:t1" });
    });

    it("name no chain when the snapshot has none", async () => {
        await resume(undefined);

        expect(vi.mocked(buildAgentTools).mock.lastCall?.[1]).not.toHaveProperty("chainSource");
    });
});

describe("a resumed sub-agent child's own delegation", () => {
    it("is refused while another child of its task waits", async () => {
        await resume("task:t1");

        expect(delegated).toStrictEqual({ error: expect.stringMatching(CHAIN_WAITS) });
    });

    it("falls back to the per-thread cap for a snapshot written before the chain source", async () => {
        await resume(undefined);

        expect(delegated).toHaveProperty("row");
    });
});

describe("a resumed run's turn", () => {
    const resumeWith = async (snapshot: Record<string, unknown>): Promise<unknown> => {
        let seen: unknown = "unset";

        vi.mocked(getAgent).mockResolvedValue({
            approveToolCall: vi.fn(async (toolCtx: { runTurn?: unknown }) => {
                seen = toolCtx.runTurn;

                throw new Error("stop");
            }),
            options: {},
        } as never);

        await resumeApprovedRun(
            {
                runQuery: vi.fn(async () => {
                    return { toolName: TOOL };
                }),
            } as never,
            {
                approvalId: "approval-1",
                approved: true,
                config: {
                    autoMediaEnrichment: false,
                    mcpServerNames: [],
                    model: "gpt-4o",
                    researchDepth: "balanced",
                    searchMode: "chat",
                    shouldAutoContinue: false,
                    toolNames: [TOOL],
                    ...snapshot,
                } as never,
                streamId: "stream-1",
                threadId: "thread-1",
                userId,
            },
        ).catch(() => undefined);

        return seen;
    };

    it("is the paused turn's, read from the snapshot: who sent it, its prompt and its system prompt's kinds", async () => {
        const turn = { impersonated: true, promptMessageId: "prompt-1", systemContext: ["instructions", "skills"] };

        expect(await resumeWith(turn)).toStrictEqual(turn);
    });

    it("is none for a snapshot that does not say whether an admin sent it", async () => {
        expect(await resumeWith({ promptMessageId: "prompt-1", systemContext: ["instructions"] })).toBeUndefined();
    });
});

describe("a resumed run's tool context", () => {
    it("names the reply the run belongs to: its first stream, else this one", async () => {
        await resume(undefined);

        // The snapshot in `resume` has no `replyKey`: the continuation's own stream names the reply.
        expect(toolReplyKey).toBe("stream-1");
    });
});
