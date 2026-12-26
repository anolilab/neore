/** What a device is told of the chats it holds a copy of, against the real schema. */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";
import { getGoneChats } from "./gone-chats";

const OWNER = "user-owner";
const OTHER = "user-other";

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: null, id: context.auth.userId, impersonatedBy: undefined, userId: context.auth.userId } : null,
    };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

let harness: ReturnType<typeof lunoraTest>;

const run = async <T>(body: (ctx: any) => Promise<T>): Promise<T> => (await harness.run(body as never)) as T;
const makeThread = async (fields: Record<string, unknown> = {}): Promise<string> =>
    await run(async (ctx) => await ctx.db.insert("threads", { status: "active", title: "Private title", updatedAt: 1, userId: OWNER, ...fields }));
const ask = async (threadIds: string[], userId = OWNER) => await harness.withIdentity({ userId }).query(getGoneChats as never, { threadIds } as never);

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

describe("the chats a device holds a copy of", () => {
    it("are gone once deleted or being deleted, hidden while locked or in the trash, and left out otherwise", async () => {
        const kept = await makeThread();
        const archived = await makeThread({ status: "archived" });
        const deleting = await makeThread({ deletingAt: 5 });
        const locked = await makeThread({ lockedAt: 5 });
        const trashed = await makeThread({ deleted: true });
        const deleted = await makeThread();

        await run(async (ctx) => await ctx.db.delete("threads", deleted));

        await expect(ask([kept, archived, deleting, locked, trashed, deleted, deleted])).resolves.toEqual({
            gone: [deleting, deleted],
            hidden: [locked, trashed],
        });
    });

    it("are not called gone while a grant or an organization share names them, and are once the grant is taken back", async () => {
        const [granted, revoked, shared] = [await makeThread(), await makeThread(), await makeThread()];

        await run(async (ctx) => {
            const grant = { grantedAt: 1, grantedBy: OTHER, permission: "read", userId: OWNER };

            await ctx.db.insert("threadAccess", { ...grant, revision: 1, threadId: granted });
            await ctx.db.insert("threadAccess", { ...grant, revision: -1, threadId: revoked });
            await ctx.db.insert("threadShares", {
                organizationId: "org-1",
                orgPermission: "read",
                orgSharedAt: 1,
                ownerId: OTHER,
                shareId: "1.a",
                threadId: shared,
            });
            await ctx.db.insert("member", { createdAt: 0, organizationId: "org-1", role: "member", userId: OWNER });

            // They live on their owner's shard, so the caller's holds no row of them.
            for (const threadId of [granted, revoked, shared]) {
                await ctx.db.delete("threads", threadId);
            }
        });

        await expect(ask([granted, revoked, shared])).resolves.toEqual({ gone: [revoked], hidden: [] });
    });

    it("answer the same for a stranger's chat as for none, and need a sign-in", async () => {
        const theirs = await makeThread({ lockedAt: 5 });

        await expect(ask([theirs], OTHER)).resolves.toEqual({ gone: [theirs], hidden: [] });
        await expect(harness.query(getGoneChats as never, { threadIds: [theirs] } as never)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    });
});
