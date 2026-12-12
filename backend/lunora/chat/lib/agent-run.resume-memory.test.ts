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
const MEMORY_TEXT = /allergic to peanuts|Allergic to peanuts|Vegetarian|Likes tea/;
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

            secondStep = await streamTextArgs.prepareStep?.({ instructions: sent, messages: chat.history ?? [], stepNumber: 1 });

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

/**
 * What a paused run saved before it paused: a memory search that found something, a `remember` that saved two facts, a `forget`
 * that deleted one memory, and a web result that is not memory.
 */
const HISTORY = [
    {
        content: [
            { input: { query: "allergies" }, toolCallId: "call-search", toolName: "searchMemory", type: "tool-call" },
            { input: {}, toolCallId: "call-remember", toolName: "remember", type: "tool-call" },
            { input: { memories: [{ id: "m1", memory: "Likes tea" }] }, toolCallId: "call-forget", toolName: "forget", type: "tool-call" },
            { input: { url: "https://example.test" }, toolCallId: "call-web", toolName: "browser", type: "tool-call" },
        ],
        role: "assistant",
    },
    {
        content: [
            {
                // A stored result repeats the input of its call.
                input: { query: "allergies" },
                output: { type: "json", value: { memories: [{ memory: "The user is allergic to peanuts" }] } },
                toolCallId: "call-search",
                toolName: "searchMemory",
                type: "tool-result",
            },
            {
                output: { type: "json", value: { facts: [{ memory: "Allergic to peanuts" }, { memory: "Vegetarian" }], status: "saved" } },
                toolCallId: "call-remember",
                toolName: "remember",
                type: "tool-result",
            },
            {
                output: { type: "json", value: { deleted: [{ id: "m1", memory: "Likes tea" }], status: "deleted" } },
                toolCallId: "call-forget",
                toolName: "forget",
                type: "tool-result",
            },
            { output: { type: "json", value: { title: "Example" } }, toolCallId: "call-web", toolName: "browser", type: "tool-result" },
        ],
        role: "tool",
    },
];

describe("the memory tool results of a resumed approval", () => {
    // What was written or deleted stays told as a count, as a save in a chat that is no longer private tells it; text is replaced.
    const withheld = [
        {
            content: [
                { input: { query: "" }, toolCallId: "call-search", toolName: "searchMemory", type: "tool-call" },
                { input: {}, toolCallId: "call-remember", toolName: "remember", type: "tool-call" },
                { input: { memories: [{ id: "m1" }] }, toolCallId: "call-forget", toolName: "forget", type: "tool-call" },
                HISTORY[0]!.content[3],
            ],
            role: "assistant",
        },
        {
            content: [
                {
                    input: { query: "" },
                    output: { type: "json", value: { memories: [], unavailable: "not_private" } },
                    toolCallId: "call-search",
                    toolName: "searchMemory",
                    type: "tool-result",
                },
                {
                    output: { type: "json", value: { facts: [], savedCount: 2, status: "not_private", withheldBecause: "not_private" } },
                    toolCallId: "call-remember",
                    toolName: "remember",
                    type: "tool-result",
                },
                {
                    output: { type: "json", value: { deleted: [], deletedCount: 1, status: "not_private", withheldBecause: "not_private" } },
                    toolCallId: "call-forget",
                    toolName: "forget",
                    type: "tool-result",
                },
                HISTORY[1]!.content[3],
            ],
            role: "tool",
        },
    ];

    it("are replaced where they hold memory text and keep their counts, each call keeping its result, when memory was turned off while the run waited", async () => {
        const { firstStep } = await resumedPrompt({ history: HISTORY, memoryOff: true });

        expect(firstStep).toStrictEqual({ messages: withheld });
        expect(JSON.stringify(firstStep)).not.toMatch(MEMORY_TEXT);
        expect(JSON.stringify(firstStep)).not.toContain("allergies");
    });

    it("keeps a refusal the tool itself gave, which holds no memory text", async () => {
        const refusal = {
            content: [
                {
                    output: { type: "json", value: { memories: [], unavailable: "background_run" } },
                    toolCallId: "c1",
                    toolName: "searchMemory",
                    type: "tool-result",
                },
            ],
            role: "tool",
        };
        const { firstStep } = await resumedPrompt({ history: [refusal], memoryOff: true });

        expect(firstStep).toStrictEqual({ messages: [refusal] });
    });

    it("are replaced when the chat was shared during the pause", async () => {
        const { firstStep } = await resumedPrompt({ history: HISTORY, sharedDuringPause: true });

        expect(firstStep).toStrictEqual({ messages: withheld });
    });

    it("are sent as saved while memory is on and the chat is still the owner's alone", async () => {
        const { firstStep } = await resumedPrompt({ history: HISTORY });

        expect(firstStep).toBeUndefined();
    });

    it("are sent for the continuation's first step and withheld from its next one when the chat is shared in between", async () => {
        const { firstStep, secondStep } = await resumedPrompt({ history: HISTORY, sharedAfterFirstStep: true });

        expect(firstStep).toBeUndefined();
        expect(secondStep).toMatchObject({ activeTools: [], messages: withheld });
    });
});

const FOLLOW_UP_TEXT = /Dana|invoice/i;

/** A follow-up the paused run proposed and the person approved: its call holds their own prompt, its result only ids. */
const FOLLOW_UP = [
    {
        content: [
            {
                input: { instructions: "Ping Dana about the invoice on Friday", kind: "reminder", title: "Invoice for Dana" },
                toolCallId: "call-follow-up",
                toolName: "scheduleFollowUp",
                type: "tool-call",
            },
        ],
        role: "assistant",
    },
    {
        content: [
            {
                input: { instructions: "Ping Dana about the invoice on Friday", kind: "reminder", title: "Invoice for Dana" },
                output: { type: "json", value: { id: "trigger-1", status: "created" } },
                toolCallId: "call-follow-up",
                toolName: "scheduleFollowUp",
                type: "tool-result",
            },
        ],
        role: "tool",
    },
];

describe("a follow-up the paused run proposed, on a resumed approval", () => {
    const cut = [
        {
            content: [{ ...FOLLOW_UP[0]!.content[0]!, input: { instructions: "", kind: "reminder", title: "" } }],
            role: "assistant",
        },
        { content: [{ ...FOLLOW_UP[1]!.content[0]!, input: { instructions: "", kind: "reminder", title: "" } }], role: "tool" },
    ];

    it("keeps no title or instructions when the chat was shared during the pause, and its result stays with its call", async () => {
        const { firstStep } = await resumedPrompt({ history: FOLLOW_UP, sharedDuringPause: true });

        expect(firstStep).toStrictEqual({ messages: cut });
        expect(JSON.stringify(firstStep)).not.toMatch(FOLLOW_UP_TEXT);
    });

    it("is sent as saved when only memory is off, as the chat is still the owner's alone", async () => {
        const { firstStep } = await resumedPrompt({ history: FOLLOW_UP, memoryOff: true });

        expect(firstStep).toStrictEqual({ messages: FOLLOW_UP });
    });

    it("is sent for the continuation's first step and cut from its next one when the chat is shared in between", async () => {
        const { firstStep, secondStep } = await resumedPrompt({ history: FOLLOW_UP, sharedAfterFirstStep: true });

        expect(firstStep).toBeUndefined();
        expect(secondStep).toMatchObject({ messages: cut });
    });
});
