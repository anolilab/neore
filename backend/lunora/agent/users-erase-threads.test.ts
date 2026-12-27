/** The account erasure's walk over a person's chats ends, with every chat and its rows gone, whatever happens to them meanwhile. */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { omit } from "../lib/collections";
import schema from "../schema";
import { eraseStreamingMessagesForUser } from "./gdpr";
import { addMessagesHandler } from "./messages";
import { _deletePageForUserId } from "./users";

// The registry is lazy: a function is registered only once its module has been evaluated.
const { loadAllFunctions } = await import("../_generated/functions");

await loadAllFunctions();

const OWNER = "owner-a";
/** Far more pages than the chats below take; a walk still going then does not end. */
const MAX_PAGES = 60;

interface Walk {
    isDone: boolean;
    threadInProgress: string | null;
}

const START: Walk = { isDone: false, threadInProgress: null };

describe("_deletePageForUserId", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(() => {
        harness = lunoraTest(schema as never);
    });

    afterEach(() => {
        harness.close();
    });

    const run = async <T>(work: (ctx: any) => Promise<T>): Promise<T> => await harness.run(work as never);

    const message = async (ctx: any, threadId: string, order: number, status = "success") =>
        await ctx.db.insert("messages", { order, status, stepOrder: 0, threadId, tool: false, userId: OWNER });

    const chat = async (messages = 1): Promise<string> =>
        await run(async (ctx) => {
            const threadId = await ctx.db.insert("threads", { status: "active", title: "T", userId: OWNER });

            for (let order = 0; order < messages; order += 1) {
                await message(ctx, threadId, order);
            }

            return threadId;
        });

    const stream = async (threadId: string, stateKind: "aborted" | "finished" | "streaming", order: number) => {
        await run(async (ctx) => {
            const state = {
                aborted: { kind: "aborted", reason: "stop" },
                finished: { endedAt: 1, kind: "finished" },
                streaming: { kind: "streaming", lastHeartbeat: 1 },
            };
            const streamId = await ctx.db.insert("streamingMessages", { order, state: state[stateKind], stateKind, stepOrder: 0, threadId, userId: OWNER });

            await ctx.db.insert("streamDeltas", { end: 1, parts: [{ text: "said", type: "text" }], start: 0, streamId });
        });
    };

    const page = async (at: Walk): Promise<Walk> =>
        await run(
            async (ctx) => await ctx.runMutation(_deletePageForUserId, { messagesCursor: null, threadsCursor: null, ...omit(at, ["isDone"]), userId: OWNER }),
        );

    const walkToTheEnd = async (from: Walk = START): Promise<void> => {
        let at = from;

        for (let pages = 0; pages < MAX_PAGES && !at.isDone; pages += 1) {
            at = await page(at);
        }

        expect(at.isDone).toBe(true);
    };

    const left = async () =>
        await run(async (ctx) => {
            const count = async (table: string) => {
                const { page: rows } = await ctx.db[table].findMany({});

                return rows.length;
            };

            return {
                deltas: await count("streamDeltas"),
                messages: await count("messages"),
                streams: await count("streamingMessages"),
                threads: await count("threads"),
            };
        });

    const NOTHING = { deltas: 0, messages: 0, streams: 0, threads: 0 };

    it.each([1, 3])("deletes %i chats with their messages, the last one included, and ends", async (chats) => {
        for (let index = 0; index < chats; index += 1) {
            await chat();
        }

        await walkToTheEnd();
        await expect(left()).resolves.toStrictEqual(NOTHING);
    });

    it.each([
        ["is archived", { status: "archived" }],
        ["is moved to the trash", { deleted: true, deletedAt: 1 }],
    ])("finds a chat that %s while another is deleted", async (_case, patch) => {
        const threads = [await chat(), await chat()];
        const at = await page(START);
        const other = threads.find((threadId) => threadId !== at.threadInProgress);

        await run(async (ctx) => await ctx.db.patch("threads", other, patch));
        await walkToTheEnd(at);
        await expect(left()).resolves.toStrictEqual(NOTHING);
    });

    it("finds a message that finished, and one that was saved, after the walk had passed its place", async () => {
        const threadId = await chat(150);
        const pending = await run(async (ctx) => await message(ctx, threadId, 0, "pending"));
        const at = await page(START);

        await run(async (ctx) => {
            const row = await ctx.db.get("messages", pending);

            if (row !== null) {
                await ctx.db.patch("messages", pending, { status: "success" });
            }
        });

        const afterMessages = await page(at);

        await run(async (ctx) => await message(ctx, threadId, 999));
        await walkToTheEnd(afterMessages);
        await expect(left()).resolves.toStrictEqual(NOTHING);
    });

    it("deletes the streams of every state with their text, whatever order they have", async () => {
        const threadId = await chat();

        await stream(threadId, "aborted", 5);
        await stream(threadId, "finished", 2);
        await stream(threadId, "streaming", 9);
        await walkToTheEnd();
        await expect(left()).resolves.toStrictEqual(NOTHING);
    });

    it("deletes the text of an abandoned stream with it", async () => {
        const threadId = await chat();

        await stream(threadId, "finished", 1);
        await run(async (ctx) => await ctx.db.delete("threads", threadId));

        for (let pages = 0; pages < MAX_PAGES; pages += 1) {
            const { hasMore } = await run(async (ctx) => await eraseStreamingMessagesForUser(ctx, OWNER));

            if (!hasMore) {
                break;
            }
        }

        await expect(left()).resolves.toMatchObject({ deltas: 0, streams: 0 });
    });

    it("takes no message for a chat that is gone", async () => {
        const threadId = await chat();

        await walkToTheEnd();

        const late = run(async (ctx) => {
            await addMessagesHandler(ctx, { messages: [{ message: { content: "late", role: "assistant" } }], threadId, userId: OWNER } as never);
        });

        await expect(late).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(left()).resolves.toStrictEqual(NOTHING);
    });
});
