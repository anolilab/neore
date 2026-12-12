/**
 * A run that paused for an approval replays the system prompt it saved. When the chat stopped being the owner's alone during
 * the pause, the continuation's model call goes out without the memory block; a chat that is still theirs alone, a locked
 * one too, keeps the prompt as saved. A chat shared after the continuation's first step loses the block from its next one
 * (`recheckMemoryEachStep`). The chat check is the real one (`getMemoryChatRefusal`) over a seeded thread.
 */
import { buildMemoryContext } from "@neore/ai/prompts";
import { lunoraTest } from "@lunora/testing";
import { afterEach, describe, expect, it, vi } from "vitest";

import { internal } from "../../_generated/internal";
import schema from "../../schema";
import { getMemoryChatRefusal } from "../memory-chat";

import getAgent from "./get-agent";
import { resumeApprovedRun } from "./agent-run";
import { MEMORY_RESULT_WITHHELD } from "./private-tool-results";

vi.mock("./get-agent", () => {
    return { default: vi.fn() };
});
vi.mock("./agent-tools", () => {
    return {
        buildAgentTools: vi.fn(async () => {
            return { mcpClients: [], mcpLabels: {}, mcpServerNames: [], permissionKeys: {}, tools: {} };
        }),
    };
});

const OWNER = "user-owner";
const GUEST = "user-guest";

const MEMORY = buildMemoryContext([{ category: "preference", confidence: 90, memory: "The user is allergic to peanuts", score: 0.8 }], { today: "2026-11-29" });
const WITHOUT_MEMORY = ["You are a helpful assistant.", "PROJECT CONTEXT:\nShip the launch notes."].join("\n\n");
/** The paused run's final prompt, as a chat run composes it: the agent's instructions, then the memory block first among the parts. */
const SAVED_PROMPT = ["You are a helpful assistant.", MEMORY, "PROJECT CONTEXT:\nShip the launch notes."].join("\n\n");

let harness: ReturnType<typeof lunoraTest> | undefined;

type PrepareStep = (step: { instructions?: unknown; messages: unknown[]; stepNumber: number }) => Promise<unknown>;

/** Shares the owner's chat with the guest, read only. */
const shareChat = async (ctx: any, threadId: string): Promise<void> => {
    await ctx.db.insert("threadAccess", {
        grantedAt: Date.now() - 1,
        grantedBy: OWNER,
        ownerId: OWNER,
        permission: "read",
        threadId,
        userId: GUEST,
    });
};

afterEach(() => {
    harness?.close();
    harness = undefined;
});

/**
 * Seeds the owner's chat (locked or shared during the pause as asked), resumes its approval and returns the system prompt the
 * continuation's model call carries, read when the call is made, with the chat check's calls.
 */
const resumedPrompt = async (chat: {
    history?: unknown[];
    locked?: boolean;
    memoryOff?: boolean;
    sharedAfterFirstStep?: boolean;
    sharedDuringPause?: boolean;
}) => {
    const current = lunoraTest(schema as never);

    harness = current;

    const threadId = (await current.run(async (ctx: any) => {
        const id = await ctx.db.insert("threads", {
            model: "gpt-4o",
            status: "active",
            tags: ["chat"],
            title: "Today",
            userId: OWNER,
            ...(chat.locked && { lockedAt: Date.now() }),
        });

        if (chat.sharedDuringPause) {
            await shareChat(ctx, id);
        }

        return id;
    })) as string;

    const chatChecks: unknown[] = [];
    const runQuery = vi.fn(async (reference: unknown, args: unknown) => {
        if (reference === internal.chat.memory_chat.getMemoryChatRefusal) {
            chatChecks.push(args);

            return await current.run(async (ctx: any) => await ctx.runQuery(getMemoryChatRefusal, args));
        }

        // The continuation's preferences, memory as the chat's organization policy and the person's own switch now leave it.
        if (reference === internal.auth.functions.getUserPreferencesQuery) {
            return { memoryEnabled: chat.memoryOff !== true };
        }

        return { toolName: null };
    });

    let sent: unknown;
    let firstStep: unknown;
    let secondStep: unknown;
    const agent = {
        approveToolCall: vi.fn(async (_ctx: unknown, _thread: unknown, _approval: unknown, streamTextArgs: { prepareStep?: PrepareStep; system?: unknown }) => {
            sent = streamTextArgs.system ?? agent.options.instructions;

            // The continuation's own steps, as the SDK calls them: the chat is shared, if asked, between the first and the second.
            firstStep = await streamTextArgs.prepareStep?.({ instructions: sent, messages: chat.history ?? [], stepNumber: 0 });

            if (chat.sharedAfterFirstStep) {
                await current.run(async (ctx: any) => await shareChat(ctx, threadId));
            }

            secondStep = await streamTextArgs.prepareStep?.({ instructions: sent, messages: [], stepNumber: 1 });

            throw new Error("stop after the model call is made");
        }),
        options: {} as { instructions?: string },
    };

    vi.mocked(getAgent).mockResolvedValue(agent as never);

    await resumeApprovedRun({ runQuery } as never, {
        approvalId: "approval-1",
        approved: true,
        config: { autoMediaEnrichment: false, instructions: SAVED_PROMPT, mcpServerNames: [], model: "gpt-4o", searchMode: "chat", toolNames: [] } as never,
        streamId: "stream-1",
        threadId,
        userId: OWNER,
    }).catch(() => undefined);

    expect(agent.approveToolCall).toHaveBeenCalledTimes(1);

    return { chatChecks, firstStep, secondStep, sent, threadId };
};

describe("the memory block of a resumed approval", () => {
    it("is dropped when the chat was shared during the pause, and the rest of the saved prompt is sent as it was", async () => {
        const { chatChecks, sent, threadId } = await resumedPrompt({ sharedDuringPause: true });

        expect(chatChecks).toStrictEqual([{ now: expect.any(Number), threadId, userId: OWNER }]);
        expect(sent).toBe(WITHOUT_MEMORY);
        expect(String(sent)).not.toContain("allergic to peanuts");
    });

    it("is dropped when memory was turned off, or locked off by the organization, while the run waited", async () => {
        const { sent } = await resumedPrompt({ memoryOff: true });

        expect(sent).toBe(WITHOUT_MEMORY);
        expect(String(sent)).not.toContain("allergic to peanuts");
    });

    it("is kept, after the chat is checked again, when the chat is still the owner's alone", async () => {
        const { chatChecks, secondStep, sent, threadId } = await resumedPrompt({});

        // The resume's check, then the continuation's second step's, which keeps that step as it was.
        expect(chatChecks).toStrictEqual([
            { now: expect.any(Number), threadId, userId: OWNER },
            { now: expect.any(Number), threadId, userId: OWNER },
        ]);
        expect(sent).toBe(SAVED_PROMPT);
        expect(secondStep).toBeUndefined();
    });

    it("is kept, after the chat is checked again, in a locked chat, which is still the owner's alone", async () => {
        const { chatChecks, sent, threadId } = await resumedPrompt({ locked: true });

        expect(chatChecks).toStrictEqual([
            { now: expect.any(Number), threadId, userId: OWNER },
            { now: expect.any(Number), threadId, userId: OWNER },
        ]);
        expect(sent).toBe(SAVED_PROMPT);
    });

    it("is kept for the continuation's first step and dropped from its next one when the chat is shared in between", async () => {
        const { chatChecks, secondStep, sent } = await resumedPrompt({ sharedAfterFirstStep: true });

        expect(sent).toBe(SAVED_PROMPT);
        // The resume's check, then the second step's: the first step went on the resume's.
        expect(chatChecks).toHaveLength(2);
        expect(secondStep).toStrictEqual({ activeTools: [], instructions: WITHOUT_MEMORY });
    });
});

/** What a paused run saved before it paused: a memory search that found something, and a web result that is not memory. */
const HISTORY = [
    {
        content: [
            { input: { query: "allergies" }, toolCallId: "call-memory", toolName: "searchMemory", type: "tool-call" },
            { input: { url: "https://example.test" }, toolCallId: "call-web", toolName: "browser", type: "tool-call" },
        ],
        role: "assistant",
    },
    {
        content: [
            {
                output: { type: "json", value: { memories: [{ memory: "The user is allergic to peanuts" }] } },
                toolCallId: "call-memory",
                toolName: "searchMemory",
                type: "tool-result",
            },
            { output: { type: "json", value: { title: "Example" } }, toolCallId: "call-web", toolName: "browser", type: "tool-result" },
        ],
        role: "tool",
    },
];

describe("the memory tool results of a resumed approval", () => {
    const withheld = [
        {
            content: [{ input: { query: "" }, toolCallId: "call-memory", toolName: "searchMemory", type: "tool-call" }, HISTORY[0]!.content[1]],
            role: "assistant",
        },
        {
            content: [
                { output: { type: "text", value: MEMORY_RESULT_WITHHELD }, toolCallId: "call-memory", toolName: "searchMemory", type: "tool-result" },
                HISTORY[1]!.content[1],
            ],
            role: "tool",
        },
    ];

    it("are replaced by a fixed note, each call keeping its result, when memory was turned off while the run waited", async () => {
        const { firstStep } = await resumedPrompt({ history: HISTORY, memoryOff: true });

        expect(firstStep).toStrictEqual({ messages: withheld });
        expect(JSON.stringify(firstStep)).not.toContain("allergic to peanuts");
    });

    it("are replaced when the chat was shared during the pause", async () => {
        const { firstStep } = await resumedPrompt({ history: HISTORY, sharedDuringPause: true });

        expect(firstStep).toStrictEqual({ messages: withheld });
    });

    it("are sent as saved while memory is on and the chat is still the owner's alone", async () => {
        const { firstStep } = await resumedPrompt({ history: HISTORY });

        expect(firstStep).toBeUndefined();
    });
});
