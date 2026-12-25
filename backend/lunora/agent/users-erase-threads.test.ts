/** The account erasure's walk over a person's chats ends, with every chat and its rows gone, however many chats there are. */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import schema from "../schema";
import { _deletePageForUserId } from "./users";

const OWNER = "owner-a";
/** Far more pages than the chats below take; a walk still going then does not end. */
const MAX_PAGES = 40;

describe("_deletePageForUserId", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeAll(async () => {
        const { loadAllFunctions } = await import("../_generated/functions");

        await loadAllFunctions();
    });

    beforeEach(() => {
        harness = lunoraTest(schema as never);
    });

    afterEach(() => {
        harness.close();
    });

    it.each([1, 3])("deletes %i chats with their messages, the last one included, and ends", async (chats) => {
        await harness.run(async (ctx: any) => {
            for (let chat = 0; chat < chats; chat += 1) {
                const threadId = await ctx.db.insert("threads", { status: "active", title: `T${String(chat)}`, userId: OWNER });

                await ctx.db.insert("messages", { order: 0, status: "success", stepOrder: 0, threadId, tool: false, userId: OWNER });
            }
        });

        let at: object = { messagesCursor: null, threadInProgress: null, threadsCursor: null };
        let ended = false;

        for (let pages = 0; pages < MAX_PAGES && !ended; pages += 1) {
            ({ isDone: ended, ...at } = await harness.run(
                async (ctx: any): Promise<{ isDone: boolean }> => await ctx.runMutation(_deletePageForUserId, { ...at, userId: OWNER }),
            ));
        }

        expect(ended).toBe(true);

        const left = await harness.run(async (ctx: any) => {
            const threads = await ctx.db.threads.findMany({ where: { userId: OWNER } });
            const messages = await ctx.db.messages.findMany({ where: { userId: OWNER } });

            return { messages: messages.page.length, threads: threads.page.length };
        });

        expect(left).toStrictEqual({ messages: 0, threads: 0 });
    });
});
