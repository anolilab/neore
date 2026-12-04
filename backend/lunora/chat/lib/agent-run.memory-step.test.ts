/**
 * A run checks its chat for memory at its start; a chat shared while the reply runs must not keep the memory block (or the
 * memory search tools) in the steps that follow. `recheckMemoryEachStep` checks the chat again before every step after the
 * first, with the real check (`getMemoryChatRefusal`) over a seeded thread, and drops both once the chat is no longer the
 * owner's alone. The last test runs the SDK's own step loop, so the override is the one the model is sent.
 */
import { buildLearnedProceduresContext, buildMemoryContext } from "@neore/ai/prompts";
import { lunoraTest } from "@lunora/testing";
import { generateText, jsonSchema, tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";

import { internal } from "../../_generated/internal";
import schema from "../../schema";
import { getMemoryChatRefusal } from "../memory-chat";

import { recheckMemoryEachStep, withoutAskToolsOnLastStep } from "./agent-run";

const OWNER = "user-owner";
const GUEST = "user-guest";

const MEMORY = buildMemoryContext([{ category: "preference", confidence: 90, memory: "The user is allergic to peanuts", score: 0.8 }], { today: "2026-11-29" });
const WITHOUT_MEMORY = ["You are a helpful assistant.", "PROJECT CONTEXT:\nShip the launch notes."].join("\n\n");
/** A chat run's prompt: the agent's instructions, then the memory block first among the parts. */
const SYSTEM = ["You are a helpful assistant.", MEMORY, "PROJECT CONTEXT:\nShip the launch notes."].join("\n\n");
const TOOLS = ["webSearch", "searchMemory", "searchPastChats", "remember"];

let harness: ReturnType<typeof lunoraTest> | undefined;

afterEach(() => {
    harness?.close();
    harness = undefined;
});

/** The owner's chat, with a `runQuery` that answers the chat check from it, and a way to share it while the run goes on. */
const ownerChat = async () => {
    const current = lunoraTest(schema as never);

    harness = current;

    const threadId = (await current.run(
        async (ctx: any) => await ctx.db.insert("threads", { model: "gpt-4o", status: "active", tags: ["chat"], title: "Today", userId: OWNER }),
    )) as string;
    const runQuery = vi.fn(async (reference: unknown, args: unknown) => {
        expect(reference).toBe(internal.chat.memory_chat.getMemoryChatRefusal);

        return await current.run(async (ctx: any) => await ctx.runQuery(getMemoryChatRefusal, args));
    });
    const share = async () => {
        await current.run(async (ctx: any) => {
            await ctx.db.insert("threadAccess", {
                grantedAt: Date.now() - 1,
                grantedBy: OWNER,
                ownerId: OWNER,
                permission: "read",
                threadId,
                userId: GUEST,
            });
        });
    };

    return { runQuery, share, threadId };
};

const PROCEDURES = buildLearnedProceduresContext([{ id: "p1", title: "Release the app", whenToUse: "when asked to ship" }]);
/** A run with learned procedures and no memories: the procedures block is the only private block in its prompt. */
const PROCEDURES_SYSTEM = ["You are a helpful assistant.", PROCEDURES, "PROJECT CONTEXT:\nShip the launch notes."].join("\n\n");

type PrepareStep = (step: { instructions?: unknown; stepNumber: number }) => Promise<{ activeTools?: string[]; instructions?: unknown } | undefined>;

const step = (stepNumber: number) => {
    return { instructions: SYSTEM, stepNumber };
};

describe(recheckMemoryEachStep, () => {
    it("sends no memory block and no memory search from the first step after the chat is shared, and checks no more once refused", async () => {
        const { runQuery, share, threadId } = await ownerChat();
        const args: Record<string, unknown> = {};

        recheckMemoryEachStep({ runQuery } as never, args, { system: SYSTEM, threadId, toolNames: TOOLS, userId: OWNER });

        const prepareStep = args.prepareStep as PrepareStep;

        // The first step goes on the check the run made at its start.
        await expect(prepareStep(step(0))).resolves.toBeUndefined();
        expect(runQuery).not.toHaveBeenCalled();

        await share();

        await expect(prepareStep(step(1))).resolves.toStrictEqual({ activeTools: ["webSearch", "remember"], instructions: WITHOUT_MEMORY });
        expect(runQuery).toHaveBeenCalledTimes(1);
        expect(runQuery).toHaveBeenCalledWith(internal.chat.memory_chat.getMemoryChatRefusal, { now: expect.any(Number), threadId, userId: OWNER });

        // Latched: the next step is refused as well, without another query.
        await expect(prepareStep(step(2))).resolves.toStrictEqual({ activeTools: ["webSearch", "remember"], instructions: WITHOUT_MEMORY });
        expect(runQuery).toHaveBeenCalledTimes(1);
    });

    it("drops the procedures block and procedure_read after the chat is shared, on a run that holds procedures and no memories", async () => {
        const { runQuery, share, threadId } = await ownerChat();
        const args: Record<string, unknown> = {};

        // No memory block and no memory tool: only the procedures block and its tool arm the re-check.
        recheckMemoryEachStep({ runQuery } as never, args, {
            system: PROCEDURES_SYSTEM,
            threadId,
            toolNames: ["webSearch", "procedure_read"],
            userId: OWNER,
        });

        const prepareStep = args.prepareStep as PrepareStep;

        await expect(prepareStep({ instructions: PROCEDURES_SYSTEM, stepNumber: 0 })).resolves.toBeUndefined();
        await share();

        await expect(prepareStep({ instructions: PROCEDURES_SYSTEM, stepNumber: 1 })).resolves.toStrictEqual({
            activeTools: ["webSearch"],
            instructions: WITHOUT_MEMORY,
        });
    });

    it("arms on the procedures block alone, and on the tool alone", () => {
        for (const run of [
            { system: PROCEDURES_SYSTEM, toolNames: [] as string[] },
            { system: "No blocks here.", toolNames: ["procedure_read"] },
        ]) {
            const args: Record<string, unknown> = {};

            expect(recheckMemoryEachStep({ runQuery: vi.fn() } as never, args, { ...run, threadId: "t", userId: OWNER })).toBeDefined();
        }
    });

    it("leaves every step of a chat that stays the owner's alone as the inner hook made it, at one query per step after the first", async () => {
        const { runQuery, threadId } = await ownerChat();
        const compressed = { messages: [{ content: "short", role: "user" }] };
        const args: Record<string, unknown> = { prepareStep: vi.fn(async () => compressed) };

        recheckMemoryEachStep({ runQuery } as never, args, { system: SYSTEM, threadId, toolNames: TOOLS, userId: OWNER });

        const prepareStep = args.prepareStep as PrepareStep;

        await expect(prepareStep(step(0))).resolves.toBe(compressed);
        await expect(prepareStep(step(1))).resolves.toBe(compressed);
        await expect(prepareStep(step(2))).resolves.toBe(compressed);
        expect(runQuery).toHaveBeenCalledTimes(2);
    });

    it("drops the block when the check fails", async () => {
        const runQuery = vi.fn(async () => {
            throw new Error("shard unavailable");
        });
        const args: Record<string, unknown> = {};

        recheckMemoryEachStep({ runQuery } as never, args, { system: SYSTEM, threadId: "thread-1", toolNames: [], userId: OWNER });

        const prepareStep = args.prepareStep as PrepareStep;

        await prepareStep(step(0));

        await expect(prepareStep(step(1))).resolves.toStrictEqual({ activeTools: [], instructions: WITHOUT_MEMORY });
    });

    it("keeps what the inner hook set and narrows its tools further, on the last step of a paused child too", async () => {
        const { runQuery, share, threadId } = await ownerChat();
        const args: Record<string, unknown> = {};

        // The last step of a child that may pause offers no tool that asks: `remember` is set to ask here.
        withoutAskToolsOnLastStep(args, TOOLS, ["remember"], 2);
        recheckMemoryEachStep({ runQuery } as never, args, { system: SYSTEM, threadId, toolNames: TOOLS, userId: OWNER });

        const prepareStep = args.prepareStep as PrepareStep;

        await prepareStep(step(0));
        await share();

        await expect(prepareStep(step(1))).resolves.toStrictEqual({ activeTools: ["webSearch"], instructions: WITHOUT_MEMORY });
    });

    it("answers a call outside the steps (the wrap-up) by the same check, and stays refused", async () => {
        const { runQuery, share, threadId } = await ownerChat();
        const args: Record<string, unknown> = {};
        const allowed = recheckMemoryEachStep({ runQuery } as never, args, { system: SYSTEM, threadId, toolNames: [], userId: OWNER });

        await expect(allowed?.()).resolves.toBe(true);

        await share();

        await expect(allowed?.()).resolves.toBe(false);
        await expect(allowed?.()).resolves.toBe(false);
        expect(runQuery).toHaveBeenCalledTimes(2);
    });

    it("wraps nothing, and checks nothing, for a run with no memory block and no memory search", async () => {
        const runQuery = vi.fn();
        const inner = vi.fn(async () => undefined);
        const args: Record<string, unknown> = { prepareStep: inner };

        const allowed = recheckMemoryEachStep({ runQuery } as never, args, {
            system: WITHOUT_MEMORY,
            threadId: "thread-1",
            toolNames: ["webSearch", "remember"],
            userId: OWNER,
        });

        expect(allowed).toBeUndefined();
        expect(args.prepareStep).toBe(inner);
        expect(runQuery).not.toHaveBeenCalled();
    });

    it("is what the SDK sends the model: the second step's system prompt and tools leave memory out", async () => {
        const { runQuery, share, threadId } = await ownerChat();
        const model = new MockLanguageModelV3({
            doGenerate: async () => {
                // The first call asks for a web search; the chat is shared before the second is made.
                if (model.doGenerateCalls.length === 1) {
                    await share();

                    return {
                        content: [{ input: "{}", toolCallId: "call-1", toolName: "webSearch", type: "tool-call" as const }],
                        finishReason: { raw: undefined, unified: "tool-calls" as const },
                        usage: {
                            inputTokens: { cacheRead: undefined, cacheWrite: undefined, noCache: 1, total: 1 },
                            outputTokens: { reasoning: undefined, text: 1, total: 1 },
                        },
                        warnings: [],
                    };
                }

                return {
                    content: [{ text: "Done.", type: "text" as const }],
                    finishReason: { raw: undefined, unified: "stop" as const },
                    usage: {
                        inputTokens: { cacheRead: undefined, cacheWrite: undefined, noCache: 1, total: 1 },
                        outputTokens: { reasoning: undefined, text: 1, total: 1 },
                    },
                    warnings: [],
                };
            },
        });
        const noInput = jsonSchema<Record<string, never>>({ properties: {}, type: "object" });
        const tools = {
            searchMemory: tool({ execute: async () => "nothing", inputSchema: noInput }),
            webSearch: tool({ execute: async () => "a result", inputSchema: noInput }),
        };
        const args: Record<string, unknown> = {};

        recheckMemoryEachStep({ runQuery } as never, args, { system: SYSTEM, threadId, toolNames: Object.keys(tools), userId: OWNER });

        await generateText({
            model,
            prepareStep: args.prepareStep as never,
            prompt: "What should I cook?",
            stopWhen: ({ steps }) => steps.length >= 2,
            system: SYSTEM,
            tools,
        });

        const [first, second] = model.doGenerateCalls;
        const systemOf = (call: typeof first) => call?.prompt.find((message) => message.role === "system")?.content;
        const toolsOf = (call: typeof first) => call?.tools?.map((offered) => offered.name);

        expect(systemOf(first)).toBe(SYSTEM);
        expect(toolsOf(first)).toStrictEqual(["searchMemory", "webSearch"]);
        expect(systemOf(second)).toBe(WITHOUT_MEMORY);
        expect(toolsOf(second)).toStrictEqual(["webSearch"]);
    });
});
