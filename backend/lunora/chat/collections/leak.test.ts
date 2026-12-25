/**
 * A chat's collection is its OWNER's state: the id of a private `threadCollections` row. No read that can reach someone else (a
 * grantee, an anonymous or signed-in viewer of a public chat, a locked chat's stub) may carry `collectionId`, and the collection's
 * name and colour are only ever in the owner's own `threadCollections` rows.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: null, id: context.auth.userId, isAdmin: false, userId: context.auth.userId } : null,
    };
});

vi.mock("../../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

vi.mock("../../auth", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../../auth")>()),
        getAuthUserIdentity: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { subject: context.auth.userId, userId: context.auth.userId } : null,
    };
});

vi.mock("../../lib/audit-triggers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../../lib/audit-triggers")>()),
        auditTriggersFor: () => {
            return {};
        },
    };
});

const { default: schema } = await import("../../schema");
const agentThreads = await import("../../agent/threads");
const chatFunctions = await import("../functions");
const { getThreadWithData } = await import("../composite");
const { readPublicThread } = await import("../sharing");
const { checkThreadAccessBatchHandler, getThreadListDataBatchHandler } = await import("../../agent/threads");
const { streamRunThreadHandler } = await import("../streaming");
const { toLockedThreadStub } = await import("../../lib/thread-lock");

const OWNER = "owner";
const GRANTEE = "grantee";
const STRANGER = "stranger";
const TOKEN = "public-token-1";
const COLLECTION_NAME = "Quarterly release";

let harness: ReturnType<typeof lunoraTest>;
let threadId: string;
let lockedId: string;
let collectionId: string;
let streamId: string;

beforeEach(async () => {
    harness = lunoraTest(schema as never);

    await harness.run((async (ctx: any) => {
        collectionId = await ctx.db.insert("threadCollections", { color: "teal", createdAt: 1, name: COLLECTION_NAME, updatedAt: 1, userId: OWNER });
        threadId = await ctx.db.insert("threads", {
            collectionId,
            isPublic: true,
            model: "m",
            publicAccessToken: TOKEN,
            status: "active",
            title: "Shared chat",
            userId: OWNER,
        });
        lockedId = await ctx.db.insert("threads", { collectionId, lockedAt: 5, status: "active", title: "Locked chat", userId: OWNER });
        await ctx.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, ownerId: OWNER, permission: "write", threadId, userId: GRANTEE });
        streamId = await ctx.db.insert("persistentStreams", {
            expiresAt: Date.now() + 600_000,
            messageId: "message-1",
            status: "pending",
            threadId,
            userId: OWNER,
        });
    }) as never);
});

afterEach(() => {
    harness.close();
});

const as = (userId: string | undefined) => (userId === undefined ? harness : harness.withIdentity({ userId } as never));
const seen = (value: unknown) => JSON.stringify(value ?? null);

/** Every read that can reach a non-owner, called as that viewer. Each answers the chat, never the owner's collection. */
const readers: [string, (viewer: string | undefined) => Promise<unknown>][] = [
    ["agent threads.getThread", async (viewer) => await as(viewer).query(agentThreads.getThread as never, { threadId } as never)],
    ["chat functions.getThread", async (viewer) => await as(viewer).query(chatFunctions.getThread as never, { threadId } as never)],
    ["composite getThreadWithData", async (viewer) => await as(viewer).query(getThreadWithData as never, { threadId } as never)],
    [
        "checkThreadAccessBatchHandler",
        async (viewer) =>
            await harness.run(
                (async (ctx: any) =>
                    await checkThreadAccessBatchHandler(ctx, { threadId: threadId as never, unlockProof: undefined, userId: viewer ?? "" })) as never,
            ),
    ],
    [
        "streamRunThreadHandler",
        async (viewer) =>
            await harness.run((async (ctx: any) => await streamRunThreadHandler(ctx, { streamId: streamId as never, userId: viewer ?? "" })) as never),
    ],
    ["public share page", async () => await harness.run((async (ctx: any) => await ctx.runQuery(readPublicThread, { publicAccessToken: TOKEN })) as never)],
];

describe("a chat's collection is its owner's alone", () => {
    it("is on the owner's own reads (the control for the cases below)", async () => {
        expect(seen(await as(OWNER).query(agentThreads.getThread as never, { threadId } as never))).toContain(collectionId);
        expect(seen(await harness.run((async (ctx: any) => await getThreadListDataBatchHandler(ctx, { userId: OWNER })) as never))).toContain(collectionId);
    });

    describe.each(readers)("%s", (_name, read) => {
        it.each([
            ["a grantee", GRANTEE],
            ["a signed-in stranger", STRANGER],
            ["an anonymous viewer", undefined],
        ])("does not hand %s the collection id, its name or its colour", async (_who, viewer) => {
            // A read that refuses this viewer returns nothing, which leaks nothing.
            const answer = seen(await read(viewer).catch(() => null));

            // The grantee is admitted by every reader here: an answer without the chat means the reader failed, not that it kept quiet.
            if (viewer === GRANTEE) {
                expect(answer).toContain("Shared chat");
            }

            expect(answer).not.toContain(collectionId);
            expect(answer).not.toContain("collectionId");
            expect(answer).not.toContain(COLLECTION_NAME);
        });
    });
});

describe("a locked chat's stub", () => {
    it("keeps the collection, so a locked member stays in its collection on the owner's list", async () => {
        const row = await harness.run((async (ctx: any) => await ctx.db.get("threads", lockedId)) as never);

        expect((toLockedThreadStub(row as never) as { collectionId?: string }).collectionId).toBe(collectionId);
    });

    it("is never shown to anyone but the owner (a grantee or a stranger reads nothing of it)", async () => {
        for (const viewer of [GRANTEE, STRANGER, undefined]) {
            expect(seen(await as(viewer).query(agentThreads.getThread as never, { threadId: lockedId } as never))).not.toContain(collectionId);
        }
    });
});
