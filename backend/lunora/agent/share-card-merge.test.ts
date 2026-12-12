/**
 * What an account merge does to share cards: nothing. The merge re-points the guest's invites, grants and share rows to the account it
 * converted to (`lib/account-merge.ts`) and leaves the cards alone; the account's daily discovery pass (`share-card-jobs.ts`) rebuilds
 * the card, re-owning one the guest made, and the guest's own cards are erased with the guest (`auth/hooks.ts#deleteMergedGuest`).
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { acquireMergeLease, reassignGlobalRows } from "../lib/account-merge";
import schema from "../schema";
import { discoverShareCards, discoverShareCardsContinue } from "./share-card-jobs";
import { insertThread } from "./table-writes";

const NOW = 1_800_000_000_000;
const { shard } = vi.hoisted(() => {
    return { shard: { current: "" } };
});

vi.mock("../lib/shard-context", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/shard-context")>()), currentUserShard: () => shard.current };
});

let harness: ReturnType<typeof lunoraTest>;

beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    vi.useRealTimers();
    harness.close();
});

describe("a guest merged into an account", () => {
    it("has its invite re-pointed and its card left, and the account's discovery pass makes the card the account's own", async () => {
        const run = async <T>(body: (ctx: any) => Promise<T>): Promise<T> => await harness.run(body as never);
        const account = await run(
            async (ctx) => await ctx.db.insert("user", { createdAt: 0, email: "a@example.com", emailVerified: true, name: "a", updatedAt: 0 }),
        );
        const threadId = await run(
            async (ctx) => await insertThread(ctx.db, { createdBy: account, mode: "text", status: "active", title: "Moved", updatedAt: NOW, userId: account }),
        );

        // As the merge leaves things: the chat is the account's already, the guest's invite and its card still name the guest.
        await run(async (ctx) => {
            await ctx.db.insert("threadInvites", {
                expiresAt: NOW + 86_400_000,
                invitedBy: "guest-x",
                invitedEmail: "x@example.com",
                inviteToken: "guest-invite",
                ownerId: "guest-x",
                permission: "read",
                status: "pending",
                threadId,
            });
            await ctx.db.insert("threadShareCards", { lastActivityAt: 1, ownerId: "guest-x", threadId, title: "Stale", updatedAt: NOW });
        });
        await run(async (ctx) => {
            const { generation } = (await ctx.runMutation(acquireMergeLease, { from: "guest-x", to: account })) as { generation: number };

            for (let call = 0; call < 10; call += 1) {
                const { done } = (await ctx.runMutation(reassignGlobalRows, { from: "guest-x", generation, to: account })) as { done: boolean };

                if (done) {
                    break;
                }
            }
        });

        const invite = await run(async (ctx) => await ctx.db.threadInvites.findFirst({ where: { threadId } }));
        const before = await run(async (ctx) => await ctx.db.threadShareCards.findFirst({ where: { threadId } }));

        expect(invite.ownerId).toBe(account);
        // The merge never touches cards.
        expect(before.ownerId).toBe("guest-x");

        shard.current = account;
        await run(async (ctx) => await ctx.runMutation(discoverShareCards, {}));
        await run(async (ctx) => await ctx.runMutation(discoverShareCardsContinue, { phase: "invites" }));

        const card = await run(async (ctx) => await ctx.db.threadShareCards.findFirst({ where: { threadId } }));
        const thread = await run(async (ctx) => await ctx.db.get("threads", threadId));

        expect({ lastActivityAt: card.lastActivityAt, ownerId: card.ownerId, title: card.title }).toStrictEqual({
            lastActivityAt: NOW,
            ownerId: account,
            title: "Moved",
        });
        expect(thread.shareCard).toBe(0);
    });
});
