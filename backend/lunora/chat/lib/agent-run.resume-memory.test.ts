/**
 * A run that paused for an approval replays the system prompt it saved. When the chat stopped being the owner's alone during
 * the pause, the continuation's model call goes out without the memory block; a chat that is still theirs alone, a locked
 * one too, keeps the prompt as saved. The chat check is the real one (`getMemoryChatRefusal`) over a seeded thread.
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
const SAVED_PROMPT = ["You are a helpful assistant.", MEMORY, "PROJECT CONTEXT:\nShip the launch notes."].join("\n\n");

let harness: ReturnType<typeof lunoraTest> | undefined;

afterEach(() => {
    harness?.close();
    harness = undefined;
});

/**
 * Seeds the owner's chat (locked or shared during the pause as asked), resumes its approval and returns the system prompt the
 * continuation's model call carries, read when the call is made, with the chat check's calls.
 */
const resumedPrompt = async (chat: { locked?: boolean; sharedDuringPause?: boolean }) => {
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
            await ctx.db.insert("threadAccess", {
                grantedAt: Date.now() - 1,
                grantedBy: OWNER,
                ownerId: OWNER,
                permission: "read",
                threadId: id,
                userId: GUEST,
            });
        }

        return id;
    })) as string;

    const chatChecks: unknown[] = [];
    const runQuery = vi.fn(async (reference: unknown, args: unknown) => {
        if (reference === internal.chat.memory_chat.getMemoryChatRefusal) {
            chatChecks.push(args);

            return await current.run(async (ctx: any) => await ctx.runQuery(getMemoryChatRefusal, args));
        }

        return { toolName: null };
    });

    let sent: unknown;
    const agent = {
        approveToolCall: vi.fn(async (_ctx: unknown, _thread: unknown, _approval: unknown, streamTextArgs: { system?: unknown }) => {
            sent = streamTextArgs.system ?? agent.options.instructions;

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

    return { chatChecks, sent, threadId };
};

describe("the memory block of a resumed approval", () => {
    it("is dropped when the chat was shared during the pause, and the rest of the saved prompt is sent as it was", async () => {
        const { chatChecks, sent, threadId } = await resumedPrompt({ sharedDuringPause: true });

        expect(chatChecks).toStrictEqual([{ now: expect.any(Number), threadId, userId: OWNER }]);
        expect(sent).toBe(WITHOUT_MEMORY);
        expect(String(sent)).not.toContain("allergic to peanuts");
    });

    it("is kept, after the chat is checked again, when the chat is still the owner's alone", async () => {
        const { chatChecks, sent, threadId } = await resumedPrompt({});

        expect(chatChecks).toStrictEqual([{ now: expect.any(Number), threadId, userId: OWNER }]);
        expect(sent).toBe(SAVED_PROMPT);
    });

    it("is kept, after the chat is checked again, in a locked chat, which is still the owner's alone", async () => {
        const { chatChecks, sent, threadId } = await resumedPrompt({ locked: true });

        expect(chatChecks).toStrictEqual([{ now: expect.any(Number), threadId, userId: OWNER }]);
        expect(sent).toBe(SAVED_PROMPT);
    });
});
