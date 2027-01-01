/**
 * The search_memory tool: what it hands the model for the memories the search found, and that it searches only in a chat
 * that is the owner's alone (`memory-chat.ts`).
 */
import { describe, expect, it, vi } from "vitest";

import { internal } from "../../_generated/internal";
import searchMemoryTool from "./search-memory";

// 23:30 UTC on the 20th is already the 21st in Auckland.
const FOUND = [{ category: "preference", confidence: 90, lastConfirmedAt: Date.UTC(2026, 10, 20, 23, 30), memory: "Likes tea", memoryId: "m1", score: 0.9 }];

/** `wrapTools` attaches the agent's ctx to the tool object; `execute` reads it from there. */
const run = (context: unknown, query = "what does the user drink") =>
    (searchMemoryTool as unknown as { execute: (input: unknown, options: unknown) => unknown }).execute.call(
        { ...searchMemoryTool, ctx: context },
        { query },
        {},
    );

const NOT_SEARCHED = /not searched/u;

const modelText = (output: unknown): string =>
    (searchMemoryTool as unknown as { toModelOutput: (options: { output: unknown }) => { value: string } }).toModelOutput.call(
        { ...searchMemoryTool, ctx: {} },
        { output },
    ).value;

/** A run in `thread-1`, whose chat check answers `refusal` (`null`: the owner's alone). */
const contextWith = (timeZone: () => Promise<string | null>, refusal: string | null = null) => {
    return {
        runAction: vi.fn(async () => FOUND),
        runQuery: vi.fn(async (reference: unknown) => {
            switch (reference) {
                case internal.agent.threads.getThreadInternal: {
                    return { _id: "thread-1", userId: "user-1" };
                }
                case internal.chat.memory_chat.getMemoryChatRefusal: {
                    return refusal;
                }
                case internal.memory.functions.getUserTimeZone: {
                    return await timeZone();
                }
                default: {
                    throw new Error("unexpected query");
                }
            }
        }),
        threadId: "thread-1",
        userId: "user-1",
    };
};

describe("search_memory", () => {
    it("dates each found memory in the user's timezone", async () => {
        await expect(run(contextWith(async () => "Pacific/Auckland"))).resolves.toMatchObject({
            memories: [{ confirmedOn: "2026-11-21", memory: "Likes tea" }],
        });
    });

    it("reads the timezone once for a search naming a time, and hands it to the search", async () => {
        const context = contextWith(async () => "Pacific/Auckland");

        await run(context, "what did I drink last week");

        expect(context.runQuery.mock.calls.filter(([reference]) => reference === internal.memory.functions.getUserTimeZone)).toHaveLength(1);
        expect(context.runAction).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ timeZone: "Pacific/Auckland" }));
        await run(context);
        expect(context.runAction).toHaveBeenLastCalledWith(expect.anything(), expect.not.objectContaining({ timeZone: expect.anything() }));
    });

    it("still returns the found memories, dated in UTC, when the timezone read fails", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

        try {
            await expect(
                run(
                    contextWith(async () => {
                        throw new Error("shard unavailable");
                    }),
                ),
            ).resolves.toMatchObject({ memories: [{ confirmedOn: "2026-11-20", memory: "Likes tea" }] });
        } finally {
            warn.mockRestore();
        }
    });

    it("checks the chat before it searches, and searches a chat the check allows", async () => {
        const context = contextWith(async () => "UTC");

        await expect(run(context)).resolves.toStrictEqual({ memories: [expect.objectContaining({ memory: "Likes tea" })] });
        expect(context.runQuery).toHaveBeenCalledWith(internal.chat.memory_chat.getMemoryChatRefusal, {
            now: expect.any(Number),
            threadId: "thread-1",
            userId: "user-1",
        });
    });

    it.each(["not_private", "background_run"])("refuses with %s and searches nothing in a chat that is not the owner's alone", async (refusal) => {
        const context = contextWith(async () => "UTC", refusal);
        const output = await run(context);

        expect(output).toStrictEqual({ memories: [], unavailable: refusal });
        expect(context.runAction).not.toHaveBeenCalled();
        expect(modelText(output)).toMatch(NOT_SEARCHED);
    });

    it("marks the chat before it hands the model a memory a sign-in not the owner's own wrote, and never passes the flag on", async () => {
        const context = { ...contextWith(async () => "UTC"), runMutation: vi.fn(async () => null) };

        context.runAction.mockResolvedValue([...FOUND, { ...FOUND[0]!, memory: "Likes coffee", memoryId: "m2", othersWrote: true }] as never);

        const output = (await run(context)) as { memories: Record<string, unknown>[] };

        expect(context.runMutation).toHaveBeenCalledWith(internal.agent.others_words_mark.markOthersWordsOfRun, { threadId: "thread-1", userId: "user-1" });
        expect(output.memories.map((memory) => memory.memory)).toStrictEqual(["Likes tea", "Likes coffee"]);
        expect(output.memories.some((memory) => "othersWrote" in memory)).toBe(false);
    });

    it("marks nothing for memories the owner wrote, and returns no memory when the mark fails", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const plain = { ...contextWith(async () => "UTC"), runMutation: vi.fn(async () => null) };

        try {
            await run(plain);

            expect(plain.runMutation).not.toHaveBeenCalled();

            const failing = {
                ...contextWith(async () => "UTC"),
                runMutation: vi.fn(async () => {
                    throw new Error("shard unavailable");
                }),
            };

            failing.runAction.mockResolvedValue([{ ...FOUND[0]!, othersWrote: true }] as never);

            await expect(run(failing)).resolves.toStrictEqual({ memories: [] });
        } finally {
            warn.mockRestore();
        }
    });

    it("refuses with no chat to check", async () => {
        const context = { ...contextWith(async () => "UTC"), threadId: undefined };

        await expect(run(context)).resolves.toStrictEqual({ memories: [], unavailable: "not_private" });
        expect(context.runAction).not.toHaveBeenCalled();
    });
});
