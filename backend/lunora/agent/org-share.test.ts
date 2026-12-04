/**
 * Sharing a chat with its organization (`org-share.ts`) and ending the share: every refusal, and every path that makes the
 * chat or the membership go. Procedures run as the caller (`withIdentity`, no active organization in the session).
 * Admission (who may READ a shared chat) is `org-share-read.test.ts`.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setThreadOrgShare } from "../chat/sharing";
import { isDeviceEligibleThread, loadEligibleThread } from "../devices/internal";
import { pastChatsRefusal } from "../chat/lib/private-chat";
import { cascadeDeleteUser } from "../auth/hooks";
import { collectOrgSharesForExport } from "./gdpr";
import schema from "../schema";
import { eraseGrantRevisionsForUser } from "./gdpr";
import { writeOrgShare } from "./org-share";
import { clearOrgShareField, eraseOrganizationShares, pruneOrganizationShares, sweepOrgSharedFields, sweepOrphanedOrganizationShares } from "./org-share-jobs";
import { insertThread } from "./table-writes";
import { enableThreadLock } from "./thread-lock";
import { deleteAllForThreadIdAsync, softDeleteThread, updateThread, updateThreadSettings } from "./threads";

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

// The harness has no shard of its own: the sweep that runs on the owner's shard needs to know whose.
vi.mock("../lib/shard-context", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/shard-context")>()), currentUserShard: () => "org-owner" };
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

const LOCKED = "A locked chat cannot be shared. Unlock it first.";
const NOT_LIVE = "A deleted, temporary or stateless chat cannot be shared with an organization.";
const OWNER = "org-owner";
const MEMBER = "org-member";
const ORG = "org-1";

let harness: ReturnType<typeof lunoraTest>;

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

const dropMember = async (userId: string, organizationId = ORG) =>
    await run(async (ctx) => {
        const row = await ctx.db.member.findFirst({ where: { organizationId, userId } });

        await ctx.db.delete("member", row._id);
    });

const dropShareRow = async (threadId: string) =>
    await run(async (ctx) => {
        const row = await ctx.db.threadShares.findFirst({ where: { threadId } });

        await ctx.db.delete("threadShares", row._id);
    });

const pageOf = async (result: Promise<any>): Promise<any[]> => {
    const { page } = await result;

    return page;
};

const sharesOf = async (threadId: string) => await run(async (ctx) => await pageOf(ctx.db.threadShares.findMany({ where: { threadId } })));
const fieldOf = async (threadId: string) =>
    await run(async (ctx) => {
        const thread = await ctx.db.get("threads", threadId);

        return thread?.orgSharedWith;
    });

beforeEach(async () => {
    process.env.STORAGE_SIGNING_SECRET = "test-storage-signing-secret";
    harness = lunoraTest(schema as never);
    await addMember(OWNER);
    await addMember(MEMBER);
});

afterEach(() => {
    harness.close();
});

describe("setThreadOrgShare refusals", () => {
    it.each([
        ["a locked chat", { lockedAt: 1 }, "BAD_REQUEST", LOCKED],
        ["a host-run chat", { runner: "host" }, "BAD_REQUEST", "A coding-agent thread runs on your computer and cannot be shared."],
        ["a temporary chat", { isTemporary: true }, "BAD_REQUEST", NOT_LIVE],
        ["a deleted chat", { deleted: true }, "BAD_REQUEST", NOT_LIVE],
        ["a stateless chat", { statelessMode: true }, "BAD_REQUEST", NOT_LIVE],
        ["a chat filed under no organization", { organizationId: undefined }, "BAD_REQUEST", "Only a chat filed under an organization can be shared with it."],
    ])("refuses %s", async (_name, extra, code, message) => {
        const threadId = await newThread(extra);

        await expect(share(threadId)).rejects.toMatchObject({ code, message });
        expect(await sharesOf(threadId)).toHaveLength(0);
        expect(await fieldOf(threadId)).toBeUndefined();
    });

    it("refuses an owner who is no longer a member of the chat's organization", async () => {
        const threadId = await newThread();

        await dropMember(OWNER);

        await expect(share(threadId)).rejects.toMatchObject({ code: "FORBIDDEN", message: "You are not a member of this chat's organization." });
    });

    it("refuses to lock a chat while it is shared, and unsharing allows it", async () => {
        const threadId = await newThread();

        await share(threadId);
        await expect(as(OWNER).mutation(enableThreadLock as never, { passcode: "passcode-1", threadId } as never)).rejects.toMatchObject({
            message: expect.stringContaining("Remove shared access"),
        });

        await share(threadId, false);
        await expect(as(OWNER).mutation(enableThreadLock as never, { passcode: "passcode-1", threadId } as never)).resolves.toBeDefined();
    });

    it("shares again as one row, and unshares a half-written share from either side", async () => {
        const threadId = await newThread();

        await share(threadId);
        await share(threadId);
        expect(await sharesOf(threadId)).toHaveLength(1);
        const [row] = await sharesOf(threadId);

        expect(row).toMatchObject({ organizationId: ORG, orgPermission: "read", ownerId: OWNER, revision: 2 });

        // The field with no row (a failed delete's other half) is repaired by share:false.
        await dropShareRow(threadId);
        await share(threadId, false);
        expect(await fieldOf(threadId)).toBeUndefined();
    });
});

describe("who may share, and what a shared chat may not do", () => {
    it("cannot share a chat, as a member who is not the owner", async () => {
        const threadId = await newThread();

        await expect(share(threadId, true, MEMBER)).rejects.toMatchObject({ code: "NOT_FOUND" });
        expect(await sharesOf(threadId)).toHaveLength(0);
    });

    it("keeps device tools out of a shared chat", async () => {
        const threadId = await newThread();
        const thread = await run(async (ctx) => await ctx.db.get("threads", threadId));

        expect(isDeviceEligibleThread(thread, OWNER, false)).toBe(true);

        await share(threadId);
        await expect(run(async (ctx) => await loadEligibleThread(ctx, threadId as never, OWNER))).resolves.toBeNull();
    });
});

describe("a share written over a chat that changed meanwhile", () => {
    it.each([
        ["locked", { lockedAt: 1 }, LOCKED],
        ["trashed", { deleted: true }, NOT_LIVE],
        ["temporary", { isTemporary: true }, NOT_LIVE],
        ["stateless", { statelessMode: true }, NOT_LIVE],
    ])("is refused when the chat became %s after the caller read it", async (_name, change, message) => {
        const threadId = await newThread();

        await run(async (ctx) => await ctx.db.patch("threads", threadId, change));
        await expect(run(async (ctx) => await writeOrgShare(ctx, threadId as never, ORG, Date.now()))).rejects.toMatchObject({ code: "BAD_REQUEST", message });
        expect(await sharesOf(threadId)).toHaveLength(0);
        expect(await fieldOf(threadId)).toBeUndefined();
    });

    it("ends with the chat becoming stateless", async () => {
        const threadId = await newThread();

        await share(threadId);
        await run(async (ctx) => await ctx.runMutation(updateThreadSettings, { patch: { statelessMode: true } as never, threadId }));

        expect(await sharesOf(threadId)).toHaveLength(0);
        expect(await fieldOf(threadId)).toBeUndefined();
    });
});

describe("what ends an organization share", () => {
    it("is ended by moving the chat to the trash", async () => {
        const threadId = await newThread();

        await share(threadId);
        await run(async (ctx) => await ctx.runMutation(softDeleteThread, { threadId }));

        expect(await sharesOf(threadId)).toHaveLength(0);
        expect(await fieldOf(threadId)).toBeUndefined();
    });

    it("is ended by deleting the chat for good", async () => {
        const threadId = await newThread();

        await share(threadId);
        await run(async (ctx) => await ctx.runMutation(deleteAllForThreadIdAsync, { threadId }));

        expect(await sharesOf(threadId)).toHaveLength(0);
    });

    it("is ended by deleting the organization", async () => {
        const threadId = await newThread();

        await share(threadId);
        await run(async (ctx) => await ctx.runMutation(eraseOrganizationShares, { organizationId: ORG }));
        expect(await sharesOf(threadId)).toHaveLength(0);

        await run(async (ctx) => await ctx.runMutation(clearOrgShareField, { threadId }));
        expect(await fieldOf(threadId)).toBeUndefined();
    });

    it("is pruned when its owner is no longer a member, and kept for an owner who is", async () => {
        const gone = await newThread();
        const kept = await run(
            async (ctx) => await insertThread(ctx.db, { createdBy: MEMBER, organizationId: ORG, status: "active", title: "K", userId: MEMBER }),
        );

        await share(gone);
        await share(kept, true, MEMBER);
        await dropMember(OWNER);
        await run(async (ctx) => await ctx.runMutation(pruneOrganizationShares, { organizationId: ORG }));

        expect(await sharesOf(gone)).toHaveLength(0);
        expect(await sharesOf(kept)).toHaveLength(1);
    });

    it("does not clear the field of a chat that was shared again meanwhile", async () => {
        const threadId = await newThread();

        await share(threadId);
        await run(async (ctx) => await ctx.runMutation(clearOrgShareField, { threadId }));

        expect(await fieldOf(threadId)).toBe(ORG);
    });
});

describe("the daily sweep", () => {
    it("deletes shares whose owner left or whose organization is gone, and keeps the rest", async () => {
        const live = (await run(async (ctx) => await ctx.db.insert("organization", { createdAt: 0, name: "Live", slug: "live" }))) as string;
        const left = await newThread({ organizationId: live });
        const kept = await newThread({ organizationId: live, userId: MEMBER });
        const gone = await newThread({ organizationId: "org-gone" });

        await addMember(OWNER, live);
        await addMember(MEMBER, live);
        await addMember(OWNER, "org-gone");
        await share(left);
        await share(kept, true, MEMBER);
        await share(gone);
        await dropMember(OWNER, live);

        await run(async (ctx) => await ctx.runMutation(sweepOrphanedOrganizationShares, {}));

        expect(await sharesOf(left)).toHaveLength(0);
        expect(await sharesOf(gone)).toHaveLength(0);
        expect(await sharesOf(kept)).toHaveLength(1);
    });
});

describe("erasing an account", () => {
    it("deletes the shares of the owner's chats", async () => {
        const threadId = await newThread();

        await share(threadId);
        await run(async (ctx) => await eraseGrantRevisionsForUser(ctx, OWNER));

        expect(await sharesOf(threadId)).toHaveLength(0);
    });
});

describe("a share that no longer matches its chat", () => {
    const refile = async (threadId: string, organizationId: string) =>
        await run(async (ctx) => await ctx.runMutation(updateThread, { patch: { organizationId }, threadId } as never));

    it("ends when the chat is filed under another organization, and stays when the organization is the same", async () => {
        const threadId = await newThread();

        await share(threadId);
        await refile(threadId, ORG);
        expect(await sharesOf(threadId)).toHaveLength(1);

        await refile(threadId, "org-2");
        expect(await sharesOf(threadId)).toHaveLength(0);
        expect(await fieldOf(threadId)).toBeUndefined();
    });

    it("has its field cleared by the shard sweep when a clear failed after the row was deleted", async () => {
        const stranded = await newThread();
        const live = await newThread();

        await share(stranded);
        await share(live);
        await dropShareRow(stranded);

        await run(async (ctx) => await ctx.runMutation(sweepOrgSharedFields, {}));

        expect(await fieldOf(stranded)).toBeUndefined();
        expect(await fieldOf(live)).toBe(ORG);
    });
});

describe("a half-written share counts as shared", () => {
    const withoutField = async (threadId: string) =>
        await run(async (ctx) => {
            const doc = await ctx.db.get("threads", threadId);

            await ctx.db.replace(
                "threads",
                threadId,
                Object.fromEntries(Object.entries(doc).filter(([key]) => !key.startsWith("_") && key !== "orgSharedWith")),
            );
        });

    it("keeps device tools out of a chat whose row remains without its field", async () => {
        const threadId = await newThread();

        await share(threadId);
        await withoutField(threadId);

        await expect(run(async (ctx) => await loadEligibleThread(ctx, threadId as never, OWNER))).resolves.toBeNull();
    });

    it("counts a chat with only the field as shared with others, for the private-chat checks", async () => {
        const threadId = await newThread({ orgSharedWith: ORG });
        const thread = await run(async (ctx) => await ctx.db.get("threads", threadId));

        await expect(run(async (ctx) => await pastChatsRefusal(ctx, thread, OWNER, Date.now()))).resolves.toBe("not_private");
    });

    it("counts a chat with only the row as shared with others, for the private-chat checks", async () => {
        const threadId = await newThread();

        await share(threadId);
        await withoutField(threadId);

        const thread = await run(async (ctx) => await ctx.db.get("threads", threadId));

        await expect(run(async (ctx) => await pastChatsRefusal(ctx, thread, OWNER, Date.now()))).resolves.toBe("not_private");
    });
});

describe("pruning with the deletion that removes the member", () => {
    it("is scheduled in the deleting transaction, once per organization", async () => {
        await run(async (ctx) => {
            const userId = await ctx.db.insert("user", {
                createdAt: 0,
                email: "gone@example.com",
                emailVerified: false,
                isAnonymous: false,
                name: "G",
                updatedAt: 0,
            });

            await ctx.db.insert("member", { createdAt: 0, organizationId: "org-prune", role: "member", userId });
            await ctx.runMutation(cascadeDeleteUser, { userId });
        });

        const jobs = harness.scheduler.list().filter((job: any) => job.functionPath === "agent_org_share_jobs:pruneOrganizationShares");

        expect(jobs).toHaveLength(1);
        expect(jobs[0]?.args).toMatchObject({ organizationId: "org-prune" });
    });
});

describe("the account export", () => {
    it("carries the owner's share records as stored", async () => {
        const threadId = await newThread();

        await share(threadId);

        const stored = (await run(async (ctx) => await ctx.db.threadShares.findFirst({ where: { threadId } }))) as any;
        const exported = await run(async (ctx) => await ctx.runQuery(collectOrgSharesForExport, { userId: OWNER }));

        expect(exported.shares).toEqual([
            { organizationId: ORG, orgPermission: "read", orgSharedAt: stored.orgSharedAt, threadId, updatedAt: stored.updatedAt },
        ]);
        expect(exported.continueCursor).toBeUndefined();
    });
});
