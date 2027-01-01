/**
 * Admission to an organization-shared chat (`org-share-read.ts`): who may read it, what they may not do, where it routes.
 * Procedures run as the caller (`withIdentity`, no active organization in the session), so row-level security and the dropped
 * session organization are in play, not just the helper. Writing and ending shares is `org-share.test.ts`.
 *
 * The harness is one database for every shard: routing and the shard gate on real shards are not proven here.
 */

import type { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { threadModeForApp } from "../chat/tool-permissions";
import { getThreadBrowser } from "../browser/live-view";
import { canWriteThread } from "../chat/lib/tool-approval-claim";
import { gateThreadActionHandler, getThreadUIMessages } from "../chat/functions";
import { threadGateOutcome } from "../chat/lib/thread-gate";
import { getThreadAccess, resolveThreadShard, setThreadOrgShare } from "../chat/sharing";
import { getThreadCollections } from "../knowledge/collections";
import { getThreadKnowledge } from "../knowledge/functions";
import { getAttachmentsForChat } from "../vault/functions";
import type { GlobalSqlite } from "../../test/better-auth-dates";
import { harnessWithSqlite, storeDatesAsText } from "../../test/better-auth-dates";
import { measureDb, warmGlobalDb } from "../../test/db-cost";
import schema from "../schema";
import { addFile, getFileForUser } from "./files";
import { eraseOrganizationShares, pruneOrganizationShares } from "./org-share-jobs";
import { grantOwnerForThread } from "./sharing";
import { insertThread } from "./table-writes";
import { getThread, softDeleteThread } from "./threads";
import { list as listStreams } from "./streams";
import { resolveThreadReadAccess } from "./thread-read-access";

// The harness gives a trigger no scheduler (`share-card-triggers.harness.ts`).
vi.mock("./share-card-triggers", async (importOriginal) => {
    const { withoutScheduler } = await import("./share-card-triggers.harness");

    return withoutScheduler(await importOriginal());
});

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: null, id: context.auth.userId, isAdmin: false, userId: context.auth.userId } : null,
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

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/rate-limiter")>()), rateLimitGuard: async () => undefined };
});

vi.mock("../auth", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth")>()),
        getAuthUserIdentity: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { subject: context.auth.userId, userId: context.auth.userId } : null,
    };
});

const OWNER = "org-owner";
const MEMBER = "org-member";
const OUTSIDER = "org-outsider";
/** The organization every test shares under: a real row, since sharing checks that it still exists. */
let ORG = "";

let harness: ReturnType<typeof lunoraTest>;
let sqlite: GlobalSqlite;

const as = (userId: string) => harness.withIdentity({ userId } as never);
const run = <T>(body: (ctx: any) => Promise<T>): Promise<T> => harness.run(body as never);

const addMember = async (userId: string, organizationId = ORG) =>
    await run(async (ctx) => await ctx.db.insert("member", { createdAt: 0, organizationId, role: "member", userId }));

const newThread = async (extra: Record<string, unknown> = {}): Promise<string> =>
    await run(
        async (ctx) =>
            await insertThread(ctx.db, {
                createdBy: OWNER,
                mode: "text",
                organizationId: ORG,
                status: "active",
                title: "T",
                updatedAt: Date.now(),
                userId: OWNER,
                ...extra,
            }),
    );

const share = async (threadId: string, on = true, userId = OWNER) => await as(userId).mutation(setThreadOrgShare as never, { share: on, threadId } as never);

const dropMember = async (userId: string) =>
    await run(async (ctx) => {
        const row = await ctx.db.member.findFirst({ where: { organizationId: ORG, userId } });

        await ctx.db.delete("member", row._id);
    });

const pageOf = async (result: Promise<any>): Promise<any[]> => {
    const { page } = await result;

    return page;
};

const read = async (threadId: string, userId: string): Promise<any> => await as(userId).query(getThread as never, { threadId } as never);
const messages = async (threadId: string, userId: string): Promise<any> =>
    await as(userId).query(getThreadUIMessages as never, { paginationOpts: { cursor: null, numItems: 10 }, threadId } as never);
const gate = async (threadId: string, userId: string, level: "read" | "write") =>
    await run(async (ctx) => await threadGateOutcome(ctx, { level, primary: true, threadId: threadId as never, unlockProof: undefined, userId }));

beforeEach(async () => {
    // A pinned clock, as the revocation tests have: expiry, "joined before the share" and "joined after" never ride on how long a run took.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-01T12:00:00Z"));
    process.env.STORAGE_SIGNING_SECRET = "test-storage-signing-secret";
    ({ harness, sqlite } = harnessWithSqlite(schema));
    ORG = (await run(async (ctx) => await ctx.db.insert("organization", { createdAt: 0, name: "Org", slug: "org" }))) as string;
    await addMember(OWNER);
    await addMember(MEMBER);
});

afterEach(() => {
    harness.close();
    vi.useRealTimers();
});

describe("who reads an organization-shared chat", () => {
    it("lets a member read the thread, its messages, and refuses a non-member", async () => {
        const threadId = await newThread();

        await run(async (ctx) => {
            await ctx.db.insert("messages", {
                message: { content: "hello", role: "user" },
                order: 0,
                status: "success",
                stepOrder: 0,
                text: "hello",
                threadId,
                tool: false,
                userId: OWNER,
            });
        });
        await share(threadId);

        expect(await read(threadId, MEMBER)).toMatchObject({ _id: threadId, title: "T" });
        expect(await pageOf(messages(threadId, MEMBER))).toHaveLength(1);
        expect(await read(threadId, OUTSIDER)).toBeNull();
        await expect(messages(threadId, OUTSIDER)).rejects.toMatchObject({ message: "Access denied to this thread" });
    });

    it("lets a member read an attached file, and refuses an outsider", async () => {
        const threadId = await newThread();
        const { fileId } = (await run(
            async (ctx) =>
                await ctx.runMutation(addFile, { filename: "a.png", hash: "h-org", mediaType: "image/png", storageId: "agent-files/h-org", userId: OWNER }),
        )) as { fileId: string };

        await run(async (ctx) => {
            await ctx.db.insert("messages", { fileIds: [fileId], order: 0, status: "success", stepOrder: 0, threadId, tool: false, userId: OWNER });
        });
        await share(threadId);

        const lookup = async (userId: string) => await run(async (ctx) => await ctx.runQuery(getFileForUser, { fileId, threadId, userId }));

        expect(await lookup(MEMBER)).toMatchObject({ storageId: "agent-files/h-org" });
        expect(await lookup(OUTSIDER)).toBeNull();
    });

    it("tells a member their access is read, not owner and not a guess of read", async () => {
        const threadId = await newThread();

        await share(threadId);

        await expect(as(MEMBER).query(getThreadAccess as never, { threadId } as never)).resolves.toMatchObject({ isOwner: false, permission: "read" });
        await expect(as(OUTSIDER).query(getThreadAccess as never, { threadId } as never)).rejects.toMatchObject({
            code: "FORBIDDEN",
            message: "Access denied",
        });
    });

    it("grants nothing to a member of an organization whose chat was never shared", async () => {
        const threadId = await newThread();

        expect(await read(threadId, MEMBER)).toBeNull();
    });

    it("refuses a member once their member row is deleted", async () => {
        const threadId = await newThread();

        await share(threadId);
        expect(await read(threadId, MEMBER)).not.toBeNull();

        await run(async (ctx) => {
            const row = await ctx.db.member.findFirst({ where: { organizationId: ORG, userId: MEMBER } });

            await ctx.db.delete("member", row._id);
        });

        expect(await read(threadId, MEMBER)).toBeNull();
        await expect(messages(threadId, MEMBER)).rejects.toMatchObject({ message: "Access denied to this thread" });
    });

    it("refuses everyone once the owner has left the organization", async () => {
        const threadId = await newThread();

        await share(threadId);
        await dropMember(OWNER);

        expect(await read(threadId, MEMBER)).toBeNull();
    });

    it("refuses a share whose chat was filed under another organization since", async () => {
        const threadId = await newThread();

        await share(threadId);
        await run(async (ctx) => await ctx.db.patch("threads", threadId, { organizationId: "org-2" }));

        expect(await read(threadId, MEMBER)).toBeNull();
    });

    it("reads past an expired grant at the organization's read level, and an expired grant alone grants nothing", async () => {
        const shared = await newThread();
        const alone = await newThread();

        for (const threadId of [shared, alone]) {
            await run(async (ctx) => {
                await ctx.db.insert("threadAccess", {
                    expiresAt: Date.now() - 1000,
                    grantedAt: 0,
                    grantedBy: OWNER,
                    ownerId: OWNER,
                    permission: "write",
                    threadId,
                    userId: MEMBER,
                });
            });
        }

        await share(shared);

        expect(await read(shared, MEMBER)).not.toBeNull();
        expect(await read(alone, MEMBER)).toBeNull();
        await expect(gate(shared, MEMBER, "write")).resolves.toBe("denied");
    });

    it("answers a live read grant as a grant, whatever the organization share says: its holder keeps what the grant gave them", async () => {
        const threadId = await newThread();
        const grantee = "org-grantee-member";

        await addMember(grantee);
        await run(async (ctx) => {
            await ctx.db.insert("threadAccess", {
                expiresAt: Date.now() + 60_000,
                grantedAt: 0,
                grantedBy: OWNER,
                ownerId: OWNER,
                permission: "read",
                threadId,
                userId: grantee,
            });
        });
        await share(threadId);

        const access = await run(async (ctx) => await resolveThreadReadAccess(ctx, threadId as never, grantee));

        expect(access).toMatchObject({ expiresAt: expect.any(Number), kind: "full", permission: "read", revision: expect.any(Number), via: "grant" });
        // The owner's browser view is the grant's, not the organization's: answered, not denied.
        await expect(as(grantee).query(getThreadBrowser as never, { threadId } as never)).resolves.toMatchObject({ kind: "none" });

        // Once the grant has ended, the organization share answers, read only.
        await run(async (ctx) => {
            const grant = await ctx.db.threadAccess.findFirst({ where: { threadId, userId: grantee } });

            await ctx.db.patch("threadAccess", grant._id, { expiresAt: Date.now() - 1000 });
        });
        await expect(run(async (ctx) => await resolveThreadReadAccess(ctx, threadId as never, grantee))).resolves.toMatchObject({ via: "organization" });
    });
});

describe("what an organization member may not do", () => {
    it("is refused sending, editing and approving a tool call, and a gate that does not project what it returns", async () => {
        const threadId = await newThread();

        await share(threadId);

        // A read-level gate admits an organization reader only where its procedure projects the answer (`org-reader-projection.test.ts`).
        await expect(gate(threadId, MEMBER, "read")).resolves.toBe("denied");
        await expect(gate(threadId, MEMBER, "write")).resolves.toBe("denied");

        const thread = await run(async (ctx) => await ctx.db.get("threads", threadId));

        await expect(run(async (ctx) => await canWriteThread(ctx, thread, MEMBER))).resolves.toBe(false);
        await expect(run(async (ctx) => await canWriteThread(ctx, thread, OWNER))).resolves.toBe(true);
    });
});

describe("routing to an organization-shared chat", () => {
    it("routes a malformed chat id to the caller's own shard, as it did before routing read the thread first", async () => {
        for (const malformed of ["not-a-thread-id", "", "a/b?c=d"]) {
            await expect(run(async (ctx) => await grantOwnerForThread(ctx, malformed, MEMBER))).resolves.toBeNull();
        }
    });

    it("costs an owner routing their own unshared chat no read of the global tables", async () => {
        const threadId = await newThread();
        const { cost, result } = await measureDb(async () => await run(async (ctx) => await grantOwnerForThread(ctx, threadId, OWNER)));

        expect(result).toBeNull();
        expect(cost.global).toBe(0);
    });

    it("routes a member to the owner's shard, and the owner and an outsider to their own", async () => {
        const threadId = await newThread();

        await share(threadId);

        await expect(run(async (ctx) => await grantOwnerForThread(ctx, threadId, MEMBER))).resolves.toBe(OWNER);
        await expect(run(async (ctx) => await grantOwnerForThread(ctx, threadId, OWNER))).resolves.toBeNull();
        await expect(run(async (ctx) => await grantOwnerForThread(ctx, threadId, OUTSIDER))).resolves.toBeNull();
    });
});

describe("an organization read is of the chat, not of its owner's resources", () => {
    it("is marked as organization, and the grant and owner reads are not", async () => {
        const threadId = await newThread();

        await share(threadId);

        const asMember = await run(async (ctx) => await resolveThreadReadAccess(ctx, threadId as never, MEMBER));
        const asOwner = await run(async (ctx) => await resolveThreadReadAccess(ctx, threadId as never, OWNER));

        expect(asMember).toMatchObject({ kind: "full", via: "organization" });
        expect(asOwner).toMatchObject({ kind: "full", via: "owner" });
    });

    it("does not list who else the chat is shared with", async () => {
        const threadId = await newThread();

        await run(async (ctx) => {
            await ctx.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, ownerId: OWNER, permission: "read", threadId, userId: "someone-invited" });
        });
        await share(threadId);

        await expect(as(MEMBER).query(getThreadAccess as never, { threadId } as never)).resolves.toMatchObject({ users: [] });
        await expect(as(OWNER).query(getThreadAccess as never, { threadId } as never)).resolves.toMatchObject({
            users: [expect.objectContaining({ userId: "someone-invited" })],
        });
    });

    it("shows the owner's browser to the owner only", async () => {
        const threadId = await newThread();

        await share(threadId);

        await expect(as(MEMBER).query(getThreadBrowser as never, { threadId } as never)).resolves.toMatchObject({ kind: "denied" });
        await expect(as(OWNER).query(getThreadBrowser as never, { threadId } as never)).resolves.toMatchObject({ kind: "none" });
    });

    it("runs and approves no tool, which would use the owner's connectors and devices", async () => {
        const threadId = await newThread();

        await share(threadId);

        await expect(run(async (ctx) => await threadModeForApp(ctx, threadId, MEMBER))).resolves.toMatchObject({ allowed: false });
        await expect(run(async (ctx) => await threadModeForApp(ctx, threadId, OWNER))).resolves.toMatchObject({ allowed: true });
    });

    it("is refused for a chat that became stateless, even when the share row survived", async () => {
        const threadId = await newThread();

        await share(threadId);
        await run(async (ctx) => await ctx.db.patch("threads", threadId, { statelessMode: true }));

        expect(await read(threadId, MEMBER)).toBeNull();
    });
});

describe("a row and a field that are not the same share", () => {
    it("grants nothing for a row whose marker is not the field's, nor for a row with no field", async () => {
        const threadId = await newThread();

        await share(threadId);
        expect(await read(threadId, MEMBER)).not.toBeNull();

        // An orphan row of an earlier share: the field was replaced by another marker.
        await run(async (ctx) => await ctx.db.patch("threads", threadId, { orgShareId: "another-share" }));
        expect(await read(threadId, MEMBER)).toBeNull();

        // A row whose field is gone.
        await run(async (ctx) => {
            const doc = await ctx.db.get("threads", threadId);

            await ctx.db.replace(
                "threads",
                threadId,
                Object.fromEntries(Object.entries(doc).filter(([key]) => !key.startsWith("_") && key !== "orgSharedWith" && key !== "orgShareId")),
            );
        });
        expect(await read(threadId, MEMBER)).toBeNull();
    });
});

describe("an organization read is refused the owner's library, and keeps the chat's attachments", () => {
    it("refuses the knowledge and collection lists to an organization member, and answers a grantee as before", async () => {
        const threadId = await newThread();
        const grantee = "org-library-grantee";

        const knowledgeFileId = await run(async (ctx) => {
            await ctx.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, ownerId: OWNER, permission: "read", threadId, userId: grantee });

            const fileId = await ctx.db.insert("knowledgeFiles", {
                createdAt: 1,
                mimeType: "text/plain",
                name: "owner-library.txt",
                size: 3,
                status: "ready",
                userId: OWNER,
            });

            await ctx.db.insert("threadKnowledge", { addedAt: 5, knowledgeFileId: fileId, threadId });

            return fileId as string;
        });

        await share(threadId);

        await expect(as(MEMBER).query(getThreadKnowledge as never, { threadId } as never)).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(as(MEMBER).query(getThreadCollections as never, { threadId } as never)).rejects.toMatchObject({ code: "NOT_FOUND" });
        // The library as the grantee is sent it: the one file, with the link's date. (An organization member is refused it, above.)
        const listed: any[] = await as(grantee).query(getThreadKnowledge as never, { threadId } as never);

        expect(listed).toEqual([
            {
                _creationTime: expect.any(Number),
                _id: knowledgeFileId,
                addedAt: 5,
                createdAt: 1,
                mimeType: "text/plain",
                name: "owner-library.txt",
                size: 3,
                status: "ready",
                userId: OWNER,
            },
        ]);
        await expect(as(grantee).query(getThreadCollections as never, { threadId } as never)).resolves.toEqual([]);
        await expect(as(OWNER).query(getThreadCollections as never, { threadId } as never)).resolves.toEqual([]);
    });

    it("answers the chat's attachments to an organization member, and refuses an outsider", async () => {
        const threadId = await newThread();

        await share(threadId);

        await expect(as(MEMBER).query(getAttachmentsForChat as never, { chatId: threadId } as never)).resolves.toEqual([]);
        await expect(as(OUTSIDER).query(getAttachmentsForChat as never, { chatId: threadId } as never)).rejects.toMatchObject({ code: "FORBIDDEN" });
    });
});

describe("the files and collections attached to a chat are read by the batch", () => {
    const GRANTEE = "org-batch-grantee";

    const grant = async (ctx: any, threadId: string) =>
        await ctx.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, ownerId: OWNER, permission: "read", threadId, userId: GRANTEE });
    const newFile = async (ctx: any, userId: string, name: string): Promise<string> =>
        await ctx.db.insert("knowledgeFiles", { createdAt: 1, mimeType: "text/plain", name, size: 1, status: "ready", userId });
    const newCollection = async (ctx: any, name: string): Promise<string> =>
        await ctx.db.insert("knowledgeCollections", { createdAt: 1, name, updatedAt: 1, userId: OWNER });

    it("lists a grantee the owner's files in link order, drops a deleted file and another owner's, and keeps a repeated link", async () => {
        const threadId = await newThread();
        const { a, b, c } = await run(async (ctx) => {
            await grant(ctx, threadId);

            const fileA = await newFile(ctx, OWNER, "a.txt");
            const fileB = await newFile(ctx, OWNER, "b.txt");
            const gone = await newFile(ctx, OWNER, "gone.txt");
            const foreign = await newFile(ctx, OUTSIDER, "foreign.txt");
            const fileC = await newFile(ctx, OWNER, "c.txt");

            await ctx.db.delete("knowledgeFiles", gone);

            for (const [index, knowledgeFileId] of [fileA, fileB, gone, fileA, foreign, fileC].entries()) {
                await ctx.db.insert("threadKnowledge", { addedAt: (index + 1) * 10, knowledgeFileId, threadId });
            }

            return { a: fileA, b: fileB, c: fileC };
        });

        await warmGlobalDb(harness);

        const { cost, result } = await measureDb(async () => (await as(GRANTEE).query(getThreadKnowledge as never, { threadId } as never)) as any[]);

        expect(result.map((file) => [file._id, file.name, file.addedAt, file.userId])).toEqual([
            [a, "a.txt", 10, OWNER],
            [b, "b.txt", 20, OWNER],
            [a, "a.txt", 40, OWNER],
            [c, "c.txt", 60, OWNER],
        ]);
        // Five distinct files named by six links: one read for the lot.
        expect(cost.byTable.knowledgeFiles, JSON.stringify(cost)).toBe(1);
    });

    it("reads past a batch of ids: 95 attached files reach a grantee, in order, in two reads", async () => {
        const threadId = await newThread();
        const ids = await run(async (ctx) => {
            await grant(ctx, threadId);

            const made: string[] = [];

            for (let index = 0; index < 95; index += 1) {
                const knowledgeFileId = await newFile(ctx, OWNER, `f${String(index)}.txt`);

                await ctx.db.insert("threadKnowledge", { addedAt: index, knowledgeFileId, threadId });
                made.push(knowledgeFileId);
            }

            return made;
        });

        await warmGlobalDb(harness);

        const { cost, result } = await measureDb(async () => (await as(GRANTEE).query(getThreadKnowledge as never, { threadId } as never)) as any[]);

        expect(result.map((file) => [file._id, file.addedAt])).toEqual(ids.map((id, index) => [id, index]));
        expect(cost.byTable.knowledgeFiles, JSON.stringify(cost)).toBe(2);
    });

    it("reads no file and no collection for a chat with nothing attached", async () => {
        const threadId = await newThread();

        await run(async (ctx) => await grant(ctx, threadId));
        await warmGlobalDb(harness);

        const { cost, result } = await measureDb(async () => [
            await as(GRANTEE).query(getThreadKnowledge as never, { threadId } as never),
            await as(OWNER).query(getThreadCollections as never, { threadId } as never),
        ]);

        expect(result).toEqual([[], []]);
        expect(cost.byTable.knowledgeFiles).toBeUndefined();
        expect(cost.byTable.knowledgeCollections).toBeUndefined();
    });

    it("lists the owner the attached collections in link order, drops a deleted one, and keeps a repeated link", async () => {
        const threadId = await newThread();
        const { a, b, c } = await run(async (ctx) => {
            const one = await newCollection(ctx, "One");
            const two = await newCollection(ctx, "Two");
            const gone = await newCollection(ctx, "Gone");
            const three = await newCollection(ctx, "Three");

            await ctx.db.delete("knowledgeCollections", gone);

            for (const [index, collectionId] of [one, two, gone, one, three].entries()) {
                await ctx.db.insert("knowledgeCollectionLinks", { addedAt: (index + 1) * 10, collectionId, threadId, userId: OWNER });
            }

            return { a: one, b: two, c: three };
        });

        await warmGlobalDb(harness);

        const { cost, result } = await measureDb(async () => (await as(OWNER).query(getThreadCollections as never, { threadId } as never)) as any[]);

        expect(result).toEqual([
            { addedAt: 10, collectionId: a, isOwner: true, name: "One" },
            { addedAt: 20, collectionId: b, isOwner: true, name: "Two" },
            { addedAt: 40, collectionId: a, isOwner: true, name: "One" },
            { addedAt: 50, collectionId: c, isOwner: true, name: "Three" },
        ]);
        // Four distinct collections named by five links: one read of the global table.
        expect(cost.byTable.knowledgeCollections, JSON.stringify(cost)).toBe(1);
    });

    it("reads past a batch of ids: 95 attached collections reach their owner, in order, in two reads", async () => {
        const threadId = await newThread();
        const ids = await run(async (ctx) => {
            const made: string[] = [];

            for (let index = 0; index < 95; index += 1) {
                const collectionId = await newCollection(ctx, `C${String(index)}`);

                await ctx.db.insert("knowledgeCollectionLinks", { addedAt: index, collectionId, threadId, userId: OWNER });
                made.push(collectionId);
            }

            return made;
        });

        await warmGlobalDb(harness);

        const { cost, result } = await measureDb(async () => (await as(OWNER).query(getThreadCollections as never, { threadId } as never)) as any[]);

        expect(result.map((row) => [row.collectionId, row.addedAt])).toEqual(ids.map((id, index) => [id, index]));
        expect(cost.byTable.knowledgeCollections, JSON.stringify(cost)).toBe(2);
    });
});

describe("a share is refused to an organization reader once the chat is no longer one that can be shared", () => {
    it.each([
        ["locked", { lockedAt: 1 }],
        ["temporary", { isTemporary: true }],
        ["host-run", { runner: "host" }],
        ["being deleted", { deletingAt: 1 }],
    ])("is refused for a chat that became %s while its share was in place", async (_name, change) => {
        const threadId = await newThread();

        await share(threadId);
        expect(await read(threadId, MEMBER)).not.toBeNull();

        await run(async (ctx) => await ctx.db.patch("threads", threadId, change));

        expect(await read(threadId, MEMBER)).toBeNull();
        expect(await gate(threadId, MEMBER, "read")).toBe("denied");
    });
});

describe("a member row as better-auth stores it", () => {
    const joined = async (userId: string, createdAt: number) =>
        await run(async (ctx) => await ctx.db.insert("member", { createdAt, organizationId: ORG, role: "member", userId }));

    it("reads an ISO-string createdAt: an owner who joined before the share still admits, one who rejoined after it does not", async () => {
        const threadId = await newThread();

        // The owner's row, rewritten as text the way better-auth leaves it, from before the share.
        await dropMember(OWNER);
        storeDatesAsText(sqlite, "member", await joined(OWNER, Date.now() - 86_400_000), ["createdAt"]);
        await share(threadId);
        expect(await read(threadId, MEMBER)).not.toBeNull();

        // They leave and are added again after the share: a new row, as text, newer than the share.
        await dropMember(OWNER);
        storeDatesAsText(sqlite, "member", await joined(OWNER, Date.now() + 5000), ["createdAt"]);
        expect(await read(threadId, MEMBER)).toBeNull();
    });

    it("refuses a createdAt no clock reads", async () => {
        const threadId = await newThread();

        await share(threadId);
        expect(await read(threadId, MEMBER)).not.toBeNull();

        await dropMember(OWNER);

        const id = await joined(OWNER, 0);

        sqlite.prepare(`UPDATE "member" SET "createdAt" = 'not a date' WHERE id = ?`).run(id);
        expect(await read(threadId, MEMBER)).toBeNull();
    });
});

describe("a leftover row that is not the chat's current share", () => {
    it("may still route a member to the owner's shard, but the read is refused", async () => {
        const threadId = await newThread();

        await run(async (ctx) => {
            await ctx.db.insert("threadShares", { organizationId: ORG, orgPermission: "read", orgSharedAt: 0, ownerId: OWNER, shareId: "leftover", threadId });
        });

        await expect(as(MEMBER).query(resolveThreadShard as never, { threadId } as never)).resolves.toBe(OWNER);
        expect(await read(threadId, MEMBER)).toBeNull();
        expect(await gate(threadId, MEMBER, "read")).toBe("denied");
    });
});

describe("an owner who left and rejoined", () => {
    it("does not revive a share made before they left, while the old row and field are still there", async () => {
        const threadId = await newThread();

        await share(threadId);
        expect(await read(threadId, MEMBER)).not.toBeNull();

        // The owner leaves and is added again before the prune ran: a NEW member row, created after the share.
        await dropMember(OWNER);
        await run(async (ctx) => await ctx.db.insert("member", { createdAt: Date.now() + 5000, organizationId: ORG, role: "member", userId: OWNER }));

        expect(await read(threadId, MEMBER)).toBeNull();
    });
});

describe("owner membership rows, and rows of other organizations, that crowd a page", () => {
    it("refuses an owner whose rejoin has the very time of the share: an owner is a member before they can share", async () => {
        const threadId = await newThread();

        await share(threadId);

        const [row] = await run(async (ctx) => await pageOf(ctx.db.threadShares.findMany({ where: { threadId } })));

        await dropMember(OWNER);
        await run(async (ctx) => await ctx.db.insert("member", { createdAt: row.orgSharedAt, organizationId: ORG, role: "member", userId: OWNER }));

        expect(await read(threadId, MEMBER)).toBeNull();
    });

    it("still admits a member when the owner has many duplicate member rows that would have filled a shared page", async () => {
        const threadId = await newThread();

        await share(threadId);

        for (let index = 0; index < 12; index += 1) {
            await addMember(OWNER);
        }

        expect(await read(threadId, MEMBER)).not.toBeNull();
    });

    it("routes a member to the current share however many older rows of another organization the chat has", async () => {
        const threadId = await newThread();

        // Twelve earlier rows of another organization, older than the share that follows, and more than one page of the chat's rows.
        await run(async (ctx) => {
            for (let index = 0; index < 12; index += 1) {
                await ctx.db.insert("threadShares", {
                    organizationId: "another-organization",
                    orgPermission: "read",
                    orgSharedAt: index,
                    ownerId: OWNER,
                    shareId: `old-${String(index)}`,
                    threadId,
                });
            }
        });
        await share(threadId);

        await expect(as(MEMBER).query(resolveThreadShard as never, { threadId } as never)).resolves.toBe(OWNER);
    });
});

describe("an organization reader is not sent a collaborator's id or the provider configuration", () => {
    const providerOptions = { openai: { reasoningEffort: "high" } };

    const seed = async (threadId: string) =>
        await run(async (ctx) => {
            await ctx.db.insert("messages", {
                message: { content: "hello", role: "user" },
                order: 0,
                providerOptions,
                status: "success",
                stepOrder: 0,
                text: "hello",
                threadId,
                tool: false,
                userId: OWNER,
            });
            await ctx.db.insert("streamingMessages", {
                model: "m",
                order: 1,
                provider: "p",
                providerOptions,
                state: { kind: "streaming", lastHeartbeat: Date.now() },
                stateKind: "streaming",
                stepOrder: 0,
                threadId,
                userId: OWNER,
            });
        });

    it("keeps both out of the stream list and the message page, and keeps what follows a reply", async () => {
        const threadId = await newThread();

        await seed(threadId);
        await share(threadId);

        const streams: any[] = await as(MEMBER).query(listStreams as never, { threadId } as never);

        expect(streams).toHaveLength(1);
        expect(streams[0]).toMatchObject({ model: "m", order: 1, provider: "p", status: "streaming" });
        expect(streams[0]).not.toHaveProperty("userId");
        expect(streams[0]).not.toHaveProperty("providerOptions");

        const [row] = await pageOf(messages(threadId, MEMBER));

        expect(JSON.stringify(row)).toContain("hello");
        expect(row).not.toHaveProperty("userId");
        expect(row).not.toHaveProperty("providerOptions");
    });

    it("leaves the owner's own reads whole", async () => {
        const threadId = await newThread();

        await seed(threadId);
        await share(threadId);

        const [stream]: any[] = await as(OWNER).query(listStreams as never, { threadId } as never);
        const [row] = await pageOf(messages(threadId, OWNER));

        expect(stream).toMatchObject({ providerOptions, userId: OWNER });
        expect(row).toMatchObject({ userId: OWNER });
    });
});

describe("what ends access to an organization-shared chat", () => {
    it("ends with the chat going to the trash", async () => {
        const threadId = await newThread();

        await share(threadId);
        await run(async (ctx) => await ctx.runMutation(softDeleteThread, { threadId }));

        expect(await read(threadId, MEMBER)).toBeNull();
    });

    it("ends with the organization", async () => {
        const threadId = await newThread();

        await share(threadId);
        await run(async (ctx) => await ctx.runMutation(eraseOrganizationShares, { organizationId: ORG }));

        expect(await read(threadId, MEMBER)).toBeNull();
    });

    it("ends for the members of an owner who left, once pruned", async () => {
        const threadId = await newThread();

        await share(threadId);
        await dropMember(OWNER);
        await run(async (ctx) => await ctx.runMutation(pruneOrganizationShares, { organizationId: ORG }));

        expect(await read(threadId, MEMBER)).toBeNull();
    });
});

describe("the read gate an action asks to place a reader's space", () => {
    const gateAnswer = async (threadId: string, userId: string, allowOrganization?: boolean) => {
        const answer = await run(
            async (ctx) =>
                await gateThreadActionHandler(ctx, {
                    ...(allowOrganization !== undefined && { allowOrganization }),
                    level: "read",
                    threadId: threadId as never,
                    unlockProof: undefined,
                    userId,
                }),
        );

        return answer.outcome;
    };

    it("admits an organization reader only when the caller says it reads nothing out, and still refuses a non-member", async () => {
        const threadId = await newThread();

        await share(threadId);

        expect(await gateAnswer(threadId, MEMBER)).toBe("denied");
        expect(await gateAnswer(threadId, MEMBER, true)).toBe("ok");
        expect(await gateAnswer(threadId, OUTSIDER, true)).toBe("denied");
    });

    it("admits nothing for a chat that is not shared, and nothing once the reader left", async () => {
        const threadId = await newThread();

        expect(await gateAnswer(threadId, MEMBER, true)).toBe("denied");

        await share(threadId);
        await dropMember(MEMBER);

        expect(await gateAnswer(threadId, MEMBER, true)).toBe("denied");
    });
});
