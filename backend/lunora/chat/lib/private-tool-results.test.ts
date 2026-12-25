/**
 * The step save checks the chat again for a private-chat-only tool's result (`private-tool-results.ts`): a chat shared or
 * locked after the tool's own check stores the tool's refusal, with no private text, through the same write as every step.
 */
import { lunoraTest } from "@lunora/testing";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../../test/registered-api";
import { typedTextColumn } from "../../agent/shared";
import { addMessagesHandler } from "../../agent/messages";
import schema from "../../schema";
import { searchPastChats } from "../past-chats";
import rememberTool from "../tools/remember";

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

beforeAll(async () => {
    registerModule(registry, "agent_messages", await import("../../agent/messages"));
    registerModule(registry, "agent_threads", await import("../../agent/threads"));
    registerModule(registry, "bots_functions", await import("../../bots/functions"));
}, 30_000);

vi.mock("../../lib/audit-triggers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../../lib/audit-triggers")>()),
        auditTriggersFor: () => {
            return {};
        },
    };
});

type Harness = ReturnType<typeof lunoraTest>;

const OWNER = "user-owner";
const OTHER = "user-other";
const PRIVATE_WORDS = "Lisbon apartment near Alfama";
/** Any memory text the remember and forget results below carry. */
const MEMORY_TEXT = /Lisbon|Berlin|owns a cat/u;
/** The memory a `searchMemory` result found and the query that asked for it. */
const MEMORY_SEARCH_TEXT = /Lisbon|where does/u;
/** The past-chat words and the query that could repeat them. */
const SEARCH_TEXT = /Lisbon|Alfama/u;
/** The steps and the title a `procedure_read` result carries. */
const PROCEDURE_TEXT = /Run the build|Release the app/u;

const insertThread = (ctx: any, fields: Record<string, unknown> = {}) =>
    ctx.db.insert("threads", { model: "gpt-4o", status: "active", tags: ["chat"], title: "Today", userId: OWNER, ...fields });

const shareWithOther = (ctx: any, threadId: string) =>
    ctx.db.insert("threadAccess", { grantedAt: Date.now() - 1, grantedBy: OWNER, ownerId: OWNER, permission: "read", threadId, userId: OTHER });

/** A private chat beside an older one holding the words `searchPastChats` finds, with memory on. */
const setUp = async (harness: Harness, fields: Record<string, unknown> = {}): Promise<string> =>
    await harness.run(async (ctx: any) => {
        await ctx.db.insert("userSettings", { memoryEnabled: true, userId: OWNER });
        const older = await insertThread(ctx, { title: "Trip planning" });
        const typedText = typedTextColumn({ content: PRIVATE_WORDS, role: "user" } as never, PRIVATE_WORDS);

        await ctx.db.insert("messages", {
            createdAt: Date.UTC(2026, 2, 4),
            message: { content: PRIVATE_WORDS, role: "user" },
            order: 0,
            status: "success",
            stepOrder: 0,
            text: PRIVATE_WORDS,
            threadId: older,
            tool: false,
            typedText,
            userId: OWNER,
        });

        return await insertThread(ctx, fields);
    });

/** What the tool's own check let through: the real search, run while the chat is still private. */
const searchNow = async (harness: Harness, threadId: string) =>
    await harness.run(async (ctx: any) => await ctx.runQuery(searchPastChats, { now: Date.now(), query: "Lisbon", threadId, userId: OWNER }));

const resultPart = (toolName: string, value: unknown, toolCallId = `call-${toolName}`) => {
    return { input: {}, output: { type: "json", value }, toolCallId, toolName, type: "tool-result" };
};

/** Saves one step's tool row through the step save's write, and returns what was stored. */
const saveToolRow = async (harness: Harness, threadId: string, parts: unknown[]) =>
    await harness.run(async (ctx: any) => {
        const { messages } = await addMessagesHandler(ctx, {
            messages: [{ message: { content: parts, role: "tool" } }],
            threadId,
            userId: OWNER,
        } as never);

        return (messages[0] as { message: { content: { output: { value: unknown }; toolName: string }[] } }).message.content;
    });

/** Saves one step, its call and its result, as the step save writes them together, and returns each row's parts. */
const saveStep = async (harness: Harness, threadId: string, call: unknown, result: unknown) =>
    await harness.run(async (ctx: any) => {
        const { messages } = await addMessagesHandler(ctx, {
            messages: [{ message: { content: [call], role: "assistant" } }, { message: { content: [result], role: "tool" } }],
            threadId,
            userId: OWNER,
        } as never);

        return (messages as { message: { content: unknown[] } }[]).map((row) => row.message.content);
    });

const sharedThread = async (harness: Harness): Promise<string> =>
    await harness.run(async (ctx: any) => {
        const id = await insertThread(ctx);

        await shareWithOther(ctx, id);

        return id;
    });

describe("private-chat-only tool results at save time", () => {
    it("stores searchPastChats' result in a still-private chat, and its refusal once the chat was shared after the search", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const threadId = await setUp(harness);
            const found = await searchNow(harness, threadId);

            expect(JSON.stringify(found)).toContain(PRIVATE_WORDS);

            const kept = await saveToolRow(harness, threadId, [resultPart("searchPastChats", found, "call-1")]);

            expect(kept[0]?.output.value).toStrictEqual(found);

            // Shared between the tool's own check and the save.
            const again = await searchNow(harness, threadId);

            await harness.run(async (ctx: any) => await shareWithOther(ctx, threadId));

            const stored = await saveToolRow(harness, threadId, [resultPart("searchPastChats", again, "call-2")]);

            expect(stored[0]?.output.value).toStrictEqual({ hits: [], unavailable: "not_private" });
            expect(JSON.stringify(stored)).not.toContain("Lisbon");
        } finally {
            harness.close();
        }
    });

    it("keeps checkLimits' numbers in a private chat, and only whether each limit has room once the chat was shared", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const threadId = await setUp(harness);
            const left = {
                codingAgents: { canStartNow: 1, state: "available" },
                credits: { cap: 500, left: 300, state: "available", used: 200 },
                limits: [{ cap: 20, left: 0, limit: "messages", resetsAt: 1, state: "used_up", used: 20 }],
                space: "organization",
                subAgents: { canStartNow: 2, maxAtOnce: 3, running: 1, state: "available" },
            };
            const kept = await saveToolRow(harness, threadId, [resultPart("checkLimits", left, "call-1")]);

            expect(kept[0]?.output.value).toStrictEqual(left);

            await harness.run(async (ctx: any) => await shareWithOther(ctx, threadId));

            const stored = await saveToolRow(harness, threadId, [resultPart("checkLimits", left, "call-2")]);

            expect(stored[0]?.output.value).toStrictEqual({
                codingAgents: { state: "available" },
                credits: { state: "available" },
                limits: [{ limit: "messages", state: "used_up" }],
                numbersWithheld: true,
                space: "organization",
                subAgents: { state: "available" },
            });
        } finally {
            harness.close();
        }
    });

    it("withholds a listed tool's result in a shared chat and leaves a tool not listed beside it untouched", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const threadId = await setUp(harness);
            const found = await searchNow(harness, threadId);
            const page = { results: [{ title: "Lisbon guide", url: "https://example.com" }] };

            await harness.run(async (ctx: any) => await shareWithOther(ctx, threadId));

            const stored = await saveToolRow(harness, threadId, [resultPart("searchPastChats", found), resultPart("webSearch", page)]);

            expect(stored.map((part) => [part.toolName, part.output.value])).toStrictEqual([
                ["searchPastChats", { hits: [], unavailable: "not_private" }],
                ["webSearch", page],
            ]);
        } finally {
            harness.close();
        }
    });

    it("keeps searchMemory's result in a private or locked chat, and withholds it and its query once the chat was shared after the search", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const memories = { memories: [{ category: "context", memory: "User rents in Lisbon" }] };
            const found = { ...resultPart("searchMemory", memories), input: { query: "where does the user live" } };
            const threadId = await setUp(harness);
            const kept = await saveToolRow(harness, threadId, [found]);

            expect(kept[0]).toMatchObject({ input: { query: "where does the user live" }, output: { value: memories } });

            const lockedId = await setUp(harness, { lockedAt: Date.now() });
            const locked = await saveToolRow(harness, lockedId, [found]);

            expect(locked[0]).toMatchObject({ input: { query: "where does the user live" }, output: { value: memories } });

            // Shared between the tool's own check and the save.
            await harness.run(async (ctx: any) => await shareWithOther(ctx, threadId));

            const shared = await saveToolRow(harness, threadId, [{ ...found, toolCallId: "call-2" }]);

            expect(shared[0]).toMatchObject({ input: { query: "" }, output: { value: { memories: [], unavailable: "not_private" } } });
            expect(JSON.stringify(shared)).not.toMatch(MEMORY_SEARCH_TEXT);
        } finally {
            harness.close();
        }
    });

    it("judges each tool by its own check: a temporary chat keeps searchPastChats' result and refuses remember's", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const threadId = await setUp(harness, { isTemporary: true });
            const found = await searchNow(harness, threadId);
            const remembered = { facts: [{ asked: true, memory: "User rents in Lisbon", status: "saved" }], status: "saved" };

            const stored = await saveToolRow(harness, threadId, [resultPart("searchPastChats", found), resultPart("remember", remembered)]);

            expect(stored[0]?.output.value).toStrictEqual(found);
            expect(stored[1]?.output.value).toStrictEqual({ facts: [], savedCount: 1, status: "not_private", withheldBecause: "not_private" });
        } finally {
            harness.close();
        }
    });

    it("stores remember's and forget's refusals, with counts and no memory text, in a chat locked or shared after they ran", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const threadId = await setUp(harness);
            const remembered = { facts: [{ asked: true, memory: "User rents in Lisbon", status: "saved" }], status: "saved" };
            const forgotten = { changed: 1, deleted: ["User lives in Berlin", "User owns a cat"], status: "deleted" };
            const lookup = { candidates: [{ id: "m1", text: "User lives in Berlin" }], deleted: [], status: "needs_confirmation" };

            await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { lockedAt: Date.now() }));

            const locked = await saveToolRow(harness, threadId, [resultPart("remember", remembered), resultPart("forget", forgotten)]);

            expect(locked.map((part) => part.output.value)).toStrictEqual([
                { facts: [], savedCount: 1, status: "not_private", withheldBecause: "locked" },
                { changed: 1, deleted: [], deletedCount: 2, status: "not_private", withheldBecause: "locked" },
            ]);

            const sharedId = await sharedThread(harness);
            const shared = await saveToolRow(harness, sharedId, [resultPart("forget", lookup)]);

            expect(shared[0]?.output.value).toStrictEqual({ deleted: [], status: "not_private" });
            expect(JSON.stringify([locked, shared])).not.toMatch(MEMORY_TEXT);
        } finally {
            harness.close();
        }
    });
    it("stores a confirmed forget in a chat shared after it ran with no memory text in its input or output, on the call too", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const threadId = await sharedThread(harness);
            const input = {
                memories: [
                    { id: "m1", text: "User lives in Berlin" },
                    { id: "m2", text: "User owns a cat" },
                ],
            };
            const call = { input, toolCallId: "call-forget", toolName: "forget", type: "tool-call" };
            const result = { ...resultPart("forget", { deleted: ["User lives in Berlin", "User owns a cat"], status: "deleted" }), input };

            const [callRow, resultRow] = await saveStep(harness, threadId, call, result);

            expect(callRow).toMatchObject([{ input: { memories: [{ id: "m1" }, { id: "m2" }] }, toolCallId: "call-forget", type: "tool-call" }]);
            expect(resultRow).toMatchObject([
                {
                    input: { memories: [{ id: "m1" }, { id: "m2" }] },
                    output: { value: { deleted: [], deletedCount: 2, status: "not_private", withheldBecause: "shared" } },
                },
            ]);
            expect(JSON.stringify([callRow, resultRow])).not.toMatch(MEMORY_TEXT);
        } finally {
            harness.close();
        }
    });

    it("keeps a partly saved remember's refusal reasons and what stopped it, and the model is told all of it", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const threadId = await sharedThread(harness);
            const remembered = {
                facts: [{ asked: true, memory: "User rents in Lisbon", status: "saved" }],
                refused: ["health"],
                status: "saved",
                stopped: "not_private",
            };

            const stored = await saveToolRow(harness, threadId, [resultPart("remember", remembered)]);
            const value = stored[0]?.output.value;

            expect(value).toStrictEqual({
                facts: [],
                refused: ["health"],
                savedCount: 1,
                status: "not_private",
                stopped: "not_private",
                withheldBecause: "shared",
            });

            const tool = rememberTool as unknown as { toModelOutput: (options: { input: unknown; output: unknown; toolCallId: string }) => unknown };
            const note = JSON.stringify(tool.toModelOutput({ input: {}, output: value, toolCallId: "call-remember" }));

            expect(note).toContain("1 facts from the user's message are in memory");
            expect(note).toContain("about their health");
            expect(note).toContain("No memory text is shown, because the chat was shared with someone else.");
            expect(note).toContain(
                "Then it stopped, and nothing more was saved: facts are remembered only in a chat that is the user's alone (not shared, temporary, locked or run by an agent).",
            );
            expect(note).not.toContain("Nothing was saved");
            expect(note).not.toMatch(MEMORY_TEXT);
        } finally {
            harness.close();
        }
    });
    it("stores a withheld searchPastChats call and result with an empty query, as a later query can repeat an earlier result's words", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const threadId = await setUp(harness);
            const found = await searchNow(harness, threadId);
            const input = { query: "Alfama" };

            await harness.run(async (ctx: any) => await shareWithOther(ctx, threadId));

            const [callRow, resultRow] = await saveStep(
                harness,
                threadId,
                { input, toolCallId: "call-search", toolName: "searchPastChats", type: "tool-call" },
                { ...resultPart("searchPastChats", found, "call-search"), input },
            );

            expect(callRow).toMatchObject([{ input: { query: "" } }]);
            expect(resultRow).toMatchObject([{ input: { query: "" }, output: { value: { hits: [], unavailable: "not_private" } } }]);
            expect(JSON.stringify([callRow, resultRow])).not.toMatch(SEARCH_TEXT);
        } finally {
            harness.close();
        }
    });
    it("stores procedure_read's steps in a still-private chat, and its own refusal with the id only once the chat was shared", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const threadId = await setUp(harness);
            const steps = { found: true, note: "notes", steps: "Run the build, then tag.", title: "Release the app" };
            // A real row's id, as the run's list shows it.
            const procedureId = (await harness.run(async (ctx: any) => {
                const source = await insertThread(ctx, { title: "source" });

                return String(
                    await ctx.db.insert("learnedSkills", {
                        createdAt: 1,
                        lastUsedAt: 1,
                        source: { at: 1, threadId: source },
                        status: "active",
                        steps: "Run the build, then tag.",
                        title: "Release the app",
                        updatedAt: 1,
                        useCount: 0,
                        userId: OWNER,
                        version: 1,
                        whenToUse: "when asked to ship",
                    }),
                );
            })) as string;
            const input = { procedure: procedureId };
            const kept = await saveStep(
                harness,
                threadId,
                { input, toolCallId: "call-read", toolName: "procedure_read", type: "tool-call" },
                { ...resultPart("procedure_read", steps, "call-read"), input },
            );

            expect(kept[1]).toMatchObject([{ output: { value: steps } }]);

            await harness.run(async (ctx: any) => await shareWithOther(ctx, threadId));

            // By title: the owner's own words, stored empty. By id: kept, and the refusal holds no steps.
            const [titleCall, titleResult] = await saveStep(
                harness,
                threadId,
                { input: { procedure: "Release the app" }, toolCallId: "call-title", toolName: "procedure_read", type: "tool-call" },
                { ...resultPart("procedure_read", steps, "call-title"), input: { procedure: "Release the app" } },
            );

            expect(titleCall).toMatchObject([{ input: { procedure: "" } }]);

            // A title spelled like one token is still a title.
            const [oneTokenCall] = await saveStep(
                harness,
                threadId,
                { input: { procedure: "deploy-to-production" }, toolCallId: "call-token", toolName: "procedure_read", type: "tool-call" },
                { ...resultPart("procedure_read", steps, "call-token"), input: { procedure: "deploy-to-production" } },
            );

            expect(oneTokenCall).toMatchObject([{ input: { procedure: "" } }]);
            expect(titleResult).toMatchObject([
                {
                    input: { procedure: "" },
                    output: { value: { found: false, note: "Procedures are not read in a chat other people can read.", refused: "not_private" } },
                },
            ]);

            const [idCall, idResult] = await saveStep(
                harness,
                threadId,
                { input, toolCallId: "call-id", toolName: "procedure_read", type: "tool-call" },
                { ...resultPart("procedure_read", steps, "call-id"), input },
            );

            expect(idCall).toMatchObject([{ input: { procedure: procedureId } }]);
            expect(JSON.stringify([titleCall, titleResult, idCall, idResult])).not.toMatch(PROCEDURE_TEXT);
        } finally {
            harness.close();
        }
    });
    it("stores an approved forget's real result in a still-private chat when the save names no user, and logs no withheld part", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const threadId = await setUp(harness);
            const input = { memories: [{ id: "m1", text: "User lives in Berlin" }] };
            const result = { ...resultPart("forget", { deleted: ["User lives in Berlin"], status: "deleted" }), input };
            const { events, stored } = await harness.run(async (ctx: any) => {
                const event = vi.spyOn(ctx.log, "event");
                // As an approval's save writes it: the result alone, and no user named.
                const { messages } = await addMessagesHandler(ctx, { messages: [{ message: { content: [result], role: "tool" } }], threadId } as never);

                return { events: event.mock.calls.map(([name]) => name), stored: (messages[0] as { message: { content: unknown[] } }).message.content };
            });

            expect(stored).toStrictEqual([result]);
            expect(events).not.toContain("chat.private_tool_result_withheld");
        } finally {
            harness.close();
        }
    });

    it("cuts the input of a forget call waiting for approval in a shared chat, and leaves it in a private one", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const input = { memories: [{ id: "m1", text: "User lives in Berlin" }] };
            const call = { input, toolCallId: "call-forget", toolName: "forget", type: "tool-call" };
            const saveCall = async (threadId: string) =>
                await harness.run(async (ctx: any) => {
                    const { messages } = await addMessagesHandler(ctx, {
                        messages: [{ message: { content: [call], role: "assistant" } }],
                        threadId,
                        userId: OWNER,
                    } as never);

                    return (messages[0] as { message: { content: unknown[] } }).message.content;
                });

            const privateId = await setUp(harness);

            expect(await saveCall(privateId)).toStrictEqual([call]);

            const shared = await saveCall(await sharedThread(harness));

            expect(shared).toMatchObject([{ input: { memories: [{ id: "m1" }] }, toolCallId: "call-forget", type: "tool-call" }]);
            expect(JSON.stringify(shared)).not.toMatch(MEMORY_TEXT);
        } finally {
            harness.close();
        }
    });
    it("keeps a refusal of the tool's own (memory off) in a shared chat, cuts only its input, and logs no withheld result", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const threadId = await sharedThread(harness);
            const remembered = { facts: [], status: "memory_off" };
            const forgotten = { deleted: [], status: "memory_off" };
            const input = { memories: [{ id: "m1", text: "User lives in Berlin" }] };
            const { events, stored } = await harness.run(async (ctx: any) => {
                const event = vi.spyOn(ctx.log, "event");
                const { messages } = await addMessagesHandler(ctx, {
                    messages: [{ message: { content: [resultPart("remember", remembered), { ...resultPart("forget", forgotten), input }], role: "tool" } }],
                    threadId,
                    userId: OWNER,
                } as never);

                return { events: event.mock.calls.map(([name]) => name), stored: (messages[0] as { message: { content: unknown[] } }).message.content };
            });

            expect(stored).toMatchObject([
                { output: { type: "json", value: remembered } },
                { input: { memories: [{ id: "m1" }] }, output: { type: "json", value: forgotten } },
            ]);
            expect(JSON.stringify(stored)).not.toMatch(MEMORY_TEXT);
            expect(events).not.toContain("chat.private_tool_result_withheld");
        } finally {
            harness.close();
        }
    });
});
