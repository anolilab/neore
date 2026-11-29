/**
 * Whether a run may read the owner's memory in its chat (`memory-chat.ts`): only in a chat that is the owner's alone, which a
 * lock does not change.
 */
import { lunoraTest } from "@lunora/testing";
import { describe, expect, it } from "vitest";

import schema from "../schema";
import { getMemoryChatRefusal } from "./memory-chat";

const OWNER = "user-owner";
const OTHER = "user-other";

const refusalFor = async (fields: Record<string, unknown>, shared = false, userId = OWNER): Promise<unknown> => {
    const harness = lunoraTest(schema as never);

    try {
        return await harness.run(async (ctx: any) => {
            const threadId = await ctx.db.insert("threads", { model: "gpt-4o", status: "active", tags: ["chat"], title: "Today", userId: OWNER, ...fields });

            if (shared) {
                await ctx.db.insert("threadAccess", {
                    grantedAt: Date.now() - 1,
                    grantedBy: OWNER,
                    ownerId: OWNER,
                    permission: "read",
                    threadId,
                    userId: OTHER,
                });
            }

            return await ctx.runQuery(getMemoryChatRefusal, { now: Date.now(), threadId, userId });
        });
    } finally {
        harness.close();
    }
};

describe("getMemoryChatRefusal", () => {
    it("allows memory in the owner's private chat, and in a locked one, which is still theirs alone", async () => {
        await expect(refusalFor({})).resolves.toBeNull();
        await expect(refusalFor({ lockedAt: Date.now() })).resolves.toBeNull();
    });

    it("refuses memory in a shared or public chat, and to a collaborator in the owner's chat", async () => {
        await expect(refusalFor({}, true)).resolves.toBe("not_private");
        await expect(refusalFor({ isPublic: true })).resolves.toBe("not_private");
        await expect(refusalFor({}, false, OTHER)).resolves.toBe("not_private");
    });

    it("refuses memory in a sub-agent's chat, whose answer is posted to the chat that started it", async () => {
        await expect(refusalFor({ tags: ["sub-agent"] })).resolves.toBe("background_run");
    });
});
