/**
 * Sharing a chat with its organization (`org-share.ts`) and ending the share: every refusal, and every path that makes the
 * chat or the membership go. Procedures run as the caller (`withIdentity`, no active organization in the session).
 * Admission (who may READ a shared chat) is `org-share-read.test.ts`.
 */
import { DatabaseSync } from "node:sqlite";

import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setThreadOrgShare } from "../chat/sharing";
import { isDeviceEligibleThread, loadEligibleThread } from "../devices/internal";
import { pastChatsRefusal } from "../chat/lib/private-chat";
import { cascadeDeleteUser } from "../auth/hooks";
import { collectOrgSharesForExport } from "./gdpr";
import schema from "../schema";
import { measureDb } from "../../test/db-cost";
import { eraseGrantRevisionsForUser } from "./gdpr";
import { finishOrgShare as finishOrgShareRow, revokeOrgShare, SHARE_GRACE_MS, writeOrgShare } from "./org-share";
import {
    clearOrgShareField,
    finishOrgShare,
    eraseOrganizationShares,
    ERASE_PAGE,
    FIELD_PAGE,
    PRUNE_PAGE,
    SWEEP_PAGE,
    pruneOrganizationShares,
    sweepOrgSharedFields,
    sweepOrphanedOrganizationShares,
} from "./org-share-jobs";
import { insertThread } from "./table-writes";
import { enableThreadLock } from "./thread-lock";
import {
    _deletePageForThreadId as deletePageForThreadId,
    deleteAllForThreadIdAsync,
    insertTemporaryThread,
    softDeleteThread,
    updateThread,
    updateThreadSettings,
} from "./threads";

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

const MEMBER_QUERY = /FROM\s+"?member"?/iu;
const LOCKED = "A locked chat cannot be shared. Unlock it first.";
const NOT_LIVE = "A deleted, temporary or stateless chat cannot be shared with an organization.";
const OWNER = "org-owner";
const MEMBER = "org-member";
/** The organization every test shares under: a real row, since sharing checks that it still exists. */
let ORG = "";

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

/** Shares or unshares through the procedure; sharing then runs the row step it scheduled, as the scheduler does after the commit. */
const share = async (threadId: string, on = true, userId = OWNER) => {
    const result = await as(userId).mutation(setThreadOrgShare as never, { share: on, threadId } as never);

    if (on) {
        await settleShare(threadId);
    }

    return result;
};

const settleShare = async (threadId: string) =>
    await run(async (ctx) => {
        const thread = await ctx.db.get("threads", threadId);

        await ctx.runMutation(finishOrgShare, { organizationId: thread.orgSharedWith, shareId: thread.orgShareId, threadId });
    });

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

const countShares = async (organizationId: string): Promise<number> => {
    const { page } = await run(async (ctx) => await ctx.db.threadShares.findMany({ where: { organizationId } }));

    return page.length;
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
    ORG = (await run(async (ctx) => await ctx.db.insert("organization", { createdAt: 0, name: "Org", slug: "org" }))) as string;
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
        await as(OWNER).mutation(enableThreadLock as never, { passcode: "passcode-1", threadId } as never);

        const locked = await run(async (ctx) => await ctx.db.get("threads", threadId));

        expect(locked.lockedAt).toEqual(expect.any(Number));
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
        await expect(run(async (ctx) => await writeOrgShare(ctx, threadId as never, ORG))).rejects.toMatchObject({ code: "BAD_REQUEST", message });
        expect(await sharesOf(threadId)).toHaveLength(0);
        expect(await fieldOf(threadId)).toBeUndefined();
    });

    it("is refused when the chat was filed under another organization after the caller read it", async () => {
        const threadId = await newThread();

        await run(async (ctx) => await ctx.db.patch("threads", threadId, { organizationId: "org-2" }));
        await expect(run(async (ctx) => await writeOrgShare(ctx, threadId as never, ORG))).rejects.toMatchObject({
            code: "CONFLICT",
            message: "This chat was filed under another organization meanwhile. Try again.",
        });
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

        const [{ shareId }] = await sharesOf(threadId);

        await run(async (ctx) => await ctx.runMutation(eraseOrganizationShares, { organizationId: ORG }));
        expect(await sharesOf(threadId)).toHaveLength(0);

        await run(async (ctx) => await ctx.runMutation(clearOrgShareField, { shareId, threadId }));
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

    it("keeps the field and the row of a chat shared again between a revocation and its queued clear", async () => {
        const threadId = await newThread();

        await share(threadId);

        const [{ shareId: stale }] = await sharesOf(threadId);

        // The revocation deleted the row; before its clear ran, the owner shared again (a fresh marker in field and row).
        await dropShareRow(threadId);
        await share(threadId);
        await run(async (ctx) => await ctx.runMutation(clearOrgShareField, { shareId: stale, threadId }));

        const thread = await run(async (ctx) => await ctx.db.get("threads", threadId));
        const [row] = await sharesOf(threadId);

        expect(await fieldOf(threadId)).toBe(ORG);
        // Exactly the second share's marker, in the thread and in its row, and not the revoked share's.
        expect(thread.orgShareId).toEqual(expect.any(String));
        expect(thread.orgShareId).not.toBe(stale);
        expect(row.shareId).toBe(thread.orgShareId);
    });

    it("clears the field when the marker is the one the deleted row carried", async () => {
        const threadId = await newThread();

        await share(threadId);

        const [{ shareId }] = await sharesOf(threadId);

        await dropShareRow(threadId);
        await run(async (ctx) => await ctx.runMutation(clearOrgShareField, { shareId, threadId }));

        expect(await fieldOf(threadId)).toBeUndefined();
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
        // The organization is gone, so sharing would refuse it: the share is written below the procedure, as it was when it existed.
        await run(async (ctx) => {
            await ctx.db.patch("threads", gone, { orgSharedWith: "org-gone", orgShareId: "gone-share" });
            await ctx.db.insert("threadShares", {
                organizationId: "org-gone",
                orgPermission: "read",
                orgSharedAt: 0,
                ownerId: OWNER,
                revision: 1,
                shareId: "gone-share",
                threadId: gone,
                updatedAt: 0,
            });
        });
        await dropMember(OWNER, live);

        await run(async (ctx) => await ctx.runMutation(sweepOrphanedOrganizationShares, {}));

        expect(await sharesOf(left)).toHaveLength(0);
        expect(await sharesOf(gone)).toHaveLength(0);
        expect(await sharesOf(kept)).toHaveLength(1);
    });
});

describe("the daily sweep when a member lookup fails", () => {
    it("keeps that organization's shares, still deletes the others and schedules the next page", async () => {
        const threads = await run(async (ctx) => {
            const made: string[] = [];

            for (let index = 0; index < SWEEP_PAGE + 2; index += 1) {
                const ownerId = `lookup-owner-${String(index)}`;
                const organizationId = (await ctx.db.insert("organization", { createdAt: 0, name: `L${String(index)}`, slug: `l-${String(index)}` })) as string;
                const threadId = await insertThread(ctx.db, { createdBy: ownerId, organizationId, status: "active", title: "T", userId: ownerId });

                await ctx.db.insert("threadShares", {
                    organizationId,
                    orgPermission: "read",
                    orgSharedAt: 0,
                    ownerId,
                    revision: 1,
                    shareId: "s",
                    threadId,
                    updatedAt: 0,
                });
                made.push(threadId);
            }

            return made;
        });
        const { prepare } = DatabaseSync.prototype;
        let lookups = 0;
        const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function failSecondLookup(this: DatabaseSync, sql: string) {
            if (MEMBER_QUERY.test(sql)) {
                lookups += 1;

                if (lookups === 2) {
                    throw new Error("the member lookup failed");
                }
            }

            return prepare.call(this, sql);
        });

        try {
            await run(async (ctx) => await ctx.runMutation(sweepOrphanedOrganizationShares, {}));
        } finally {
            spy.mockRestore();
        }

        const perThread = await Promise.all(threads.map(async (threadId) => await sharesOf(threadId)));
        const left = perThread.flat();

        // The page held a full page of shares of organizations without their owner: all but one deleted, the one whose lookup failed kept, and the two past the page untouched.
        expect(left).toHaveLength(3);
        expect(harness.scheduler.list().filter((job: any) => job.functionPath === "agent_org_share_jobs:sweepOrphanedOrganizationShares")).toHaveLength(1);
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

    const sweepJobs = () => harness.scheduler.list().filter((job: any) => job.functionPath === "agent_org_share_jobs:finishOrgShare");
    const agedMarker = (label: string) => `${String(Date.now() - SHARE_GRACE_MS - 60_000)}.${label}`;

    it("never shares again a chat whose owner revoked it when the field clear failed: an aged field with no row is cleared", async () => {
        const revoked = await newThread();
        const live = await newThread();

        await share(revoked);
        await share(live);
        // The revoke deleted the row, and its field clear failed: the field is left, aged, with no row, the owner still a member.
        const marker = agedMarker("revoked");

        await dropShareRow(revoked);
        await run(async (ctx) => await ctx.db.patch("threads", revoked, { orgShareId: marker }));

        await run(async (ctx) => await ctx.runMutation(sweepOrgSharedFields, {}));

        expect(sweepJobs().filter((job: any) => job.args.shareId === marker)).toHaveLength(0);
        expect(await sharesOf(revoked)).toHaveLength(0);
        expect(await fieldOf(revoked)).toBeUndefined();
        expect(await fieldOf(live)).toBe(ORG);
    });

    it("ends unshared a re-share whose row step ran out of retries, and removes the old row with its stale marker", async () => {
        const threadId = await newThread();

        await share(threadId);

        // The owner shared again and its row step never ran: the old row still carries the old marker beside the new one.
        const marker = agedMarker("reshare");

        await as(OWNER).mutation(setThreadOrgShare as never, { share: true, threadId } as never);
        await run(async (ctx) => await ctx.db.patch("threads", threadId, { orgShareId: marker }));

        await run(async (ctx) => await ctx.runMutation(sweepOrgSharedFields, {}));

        expect(await sharesOf(threadId)).toHaveLength(0);
        expect(await fieldOf(threadId)).toBeUndefined();
        // The sweep writes no row and schedules none: only `setThreadOrgShare` and its step create rows.
        expect(sweepJobs().filter((job: any) => job.args.shareId === marker)).toHaveLength(0);
    });

    it("keeps the stale-marker row of a young re-share, and removes it once the marker is aged", async () => {
        const threadId = await newThread();

        await share(threadId);
        await as(OWNER).mutation(setThreadOrgShare as never, { share: true, threadId } as never);

        await run(async (ctx) => await ctx.runMutation(sweepOrgSharedFields, {}));
        expect(await sharesOf(threadId)).toHaveLength(1);
        expect(await fieldOf(threadId)).toBe(ORG);

        await run(async (ctx) => await ctx.db.patch("threads", threadId, { orgShareId: agedMarker("aged") }));
        await run(async (ctx) => await ctx.runMutation(sweepOrgSharedFields, {}));
        expect(await sharesOf(threadId)).toHaveLength(0);
    });

    it("leaves a field-only share younger than the grace alone, and clears an older one", async () => {
        const young = await newThread({ orgSharedWith: ORG, orgShareId: `${String(Date.now())}.young` });
        const old = await newThread({ orgSharedWith: ORG, orgShareId: agedMarker("old") });

        await run(async (ctx) => await ctx.runMutation(sweepOrgSharedFields, {}));

        // The young one still waits for its row step; the sweep must not touch what `setThreadOrgShare` reported as shared.
        expect(await fieldOf(young)).toBe(ORG);
        expect(await fieldOf(old)).toBeUndefined();
    });
});

describe("a field with no row counts as shared (the row never outlives the field)", () => {
    it("counts a chat with only the field as shared with others, for the private-chat checks", async () => {
        const threadId = await newThread({ orgSharedWith: ORG });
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
            { organizationId: ORG, orgPermission: "read", orgSharedAt: stored.orgSharedAt, revision: stored.revision, threadId, updatedAt: stored.updatedAt },
        ]);
        expect(exported.continueCursor).toBeUndefined();
    });
});

describe("the invariant: a share row exists only while the field is set", () => {
    it("holds after every step of sharing, unsharing, refiling and trashing", async () => {
        const threadId = await newThread();
        // Rows and field, each asserted on its own, so a failure names the one that broke.
        const expectState = async (rows: number, field: string | undefined) => {
            expect(await sharesOf(threadId)).toHaveLength(rows);
            expect(await fieldOf(threadId)).toBe(field);
        };

        await expectState(0, undefined);
        await share(threadId);
        await expectState(1, ORG);
        await share(threadId, false);
        await expectState(0, undefined);
        await share(threadId);
        await expectState(1, ORG);
        await run(async (ctx) => await ctx.runMutation(updateThread, { patch: { organizationId: "org-2" }, threadId } as never));
        await expectState(0, undefined);
        await run(async (ctx) => await ctx.db.patch("threads", threadId, { organizationId: ORG }));
        await share(threadId);
        await expectState(1, ORG);
        await run(async (ctx) => await ctx.runMutation(softDeleteThread, { threadId }));
        await expectState(0, undefined);
    });
});

describe("Making a shared chat temporary keeps it shared", () => {
    it("ends the share when the chat is made temporary, through either path", async () => {
        const viaInsert = await newThread();
        const viaPatch = await newThread();

        await share(viaInsert);
        await share(viaPatch);
        await run(async (ctx) => await insertTemporaryThread(ctx, { expiresAt: Date.now() + 3_600_000, threadId: viaInsert as never }));
        await run(async (ctx) => await ctx.runMutation(updateThread, { patch: { isTemporary: true }, threadId: viaPatch } as never));

        for (const threadId of [viaInsert, viaPatch]) {
            expect(await sharesOf(threadId)).toHaveLength(0);
            expect(await fieldOf(threadId)).toBeUndefined();
        }
    });
});

describe("a chat that was never shared pays no share lookup", () => {
    it("on being made temporary, or moved to the trash", async () => {
        const temporary = await newThread();
        const trashed = await newThread();

        const made = await measureDb(
            async () => await run(async (ctx) => await insertTemporaryThread(ctx, { expiresAt: Date.now() + 3_600_000, threadId: temporary as never })),
        );
        const gone = await measureDb(async () => await run(async (ctx) => await ctx.runMutation(softDeleteThread, { threadId: trashed })));

        // No field, so no row can exist (the invariant): the `.global()` table is never read.
        expect(made.cost.byTable["threadShares"] ?? 0).toBe(0);
        expect(gone.cost.byTable["threadShares"] ?? 0).toBe(0);
    });
});

describe("the row step of a share, against what happens around it", () => {
    it("removes the row it wrote when an unshare lands between its check and its write", async () => {
        const threadId = await newThread();

        await as(OWNER).mutation(setThreadOrgShare as never, { share: true, threadId } as never);

        const thread = await run(async (ctx) => await ctx.db.get("threads", threadId));

        await run(async (ctx) => {
            // The unshare commits after finish read the thread and before its row is written.
            const racing = {
                ...ctx,
                db: new Proxy(ctx.db, {
                    get: (target, property) => {
                        const value = Reflect.get(target, property, target);

                        if (property === "insert") {
                            return async (table: string, doc: object) => {
                                if (table === "threadShares") {
                                    await revokeOrgShare(ctx, threadId as never);
                                }

                                return await (value as (...a: unknown[]) => Promise<unknown>).call(target, table, doc);
                            };
                        }

                        return typeof value === "function" ? value.bind(target) : value;
                    },
                }),
            };

            await finishOrgShareRow(racing as never, { organizationId: thread.orgSharedWith, shareId: thread.orgShareId, threadId } as never, Date.now());
        });

        expect(await sharesOf(threadId)).toHaveLength(0);
        expect(await fieldOf(threadId)).toBeUndefined();
    });

    it("removes its row when the owner left the organization while it was pending", async () => {
        const threadId = await newThread();

        await as(OWNER).mutation(setThreadOrgShare as never, { share: true, threadId } as never);
        await dropMember(OWNER);
        await settleShare(threadId);

        expect(await sharesOf(threadId)).toHaveLength(0);
        // The step takes the field too, row first, so the chat reads as unshared at once instead of waiting for the sweep.
        expect(await fieldOf(threadId)).toBeUndefined();
    });

    it("deletes in one statement the row it wrote, so a share written between its read and its delete keeps its row", async () => {
        const threadId = await newThread();

        await as(OWNER).mutation(setThreadOrgShare as never, { share: true, threadId } as never);
        // The recheck will fail (the owner left), so the step goes to delete the row it wrote.
        await dropMember(OWNER);

        const thread = await run(async (ctx) => await ctx.db.get("threads", threadId));

        await run(async (ctx) => {
            const racing = {
                ...ctx,
                db: new Proxy(ctx.db, {
                    get: (target, property) => {
                        const value = Reflect.get(target, property, target);

                        if (property === "deleteWhere") {
                            return async (...parameters: unknown[]) => {
                                // A re-share patches the same row with a fresh marker between the step's read and its delete.
                                const row = await ctx.db.threadShares.findFirst({ where: { threadId } });

                                await ctx.db.patch("threadShares", row._id, { shareId: "newer-share" });

                                return await (value as (...a: unknown[]) => Promise<unknown>).apply(target, parameters);
                            };
                        }

                        return typeof value === "function" ? value.bind(target) : value;
                    },
                }),
            };

            await finishOrgShareRow(racing as never, { organizationId: thread.orgSharedWith, shareId: thread.orgShareId, threadId } as never, Date.now());
        });

        const [row] = await sharesOf(threadId);

        expect(row.shareId).toBe("newer-share");
    });

    it("clears the share's field with the row it removes, only while the field carries its marker", async () => {
        const gone = await newThread();
        const replaced = await newThread();

        for (const threadId of [gone, replaced]) {
            await as(OWNER).mutation(setThreadOrgShare as never, { share: true, threadId } as never);
        }

        const goneThread = await run(async (ctx) => await ctx.db.get("threads", gone));
        const replacedThread = await run(async (ctx) => await ctx.db.get("threads", replaced));

        await dropMember(OWNER);
        await run(
            async (ctx) =>
                await finishOrgShareRow(ctx, { organizationId: goneThread.orgSharedWith, shareId: goneThread.orgShareId, threadId: gone } as never, Date.now()),
        );
        // A newer share took the second chat's field before its older step ran: the step must leave that field alone.
        await run(async (ctx) => await ctx.db.patch("threads", replaced, { orgShareId: "newer-share" }));
        await run(
            async (ctx) =>
                await finishOrgShareRow(
                    ctx,
                    { organizationId: replacedThread.orgSharedWith, shareId: replacedThread.orgShareId, threadId: replaced } as never,
                    Date.now(),
                ),
        );

        expect(await sharesOf(gone)).toHaveLength(0);
        expect(await fieldOf(gone)).toBeUndefined();
        expect(await fieldOf(replaced)).toBe(ORG);
    });

    it("leaves the row's revision and time as the first run wrote them when the step runs twice", async () => {
        const threadId = await newThread();

        await as(OWNER).mutation(setThreadOrgShare as never, { share: true, threadId } as never);

        const thread = await run(async (ctx) => await ctx.db.get("threads", threadId));
        const args = { organizationId: thread.orgSharedWith, shareId: thread.orgShareId, threadId } as never;

        await run(async (ctx) => await finishOrgShareRow(ctx, args, 1000));
        await run(async (ctx) => await finishOrgShareRow(ctx, args, 2000));

        const rows = await sharesOf(threadId);

        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ revision: 1, shareId: thread.orgShareId, updatedAt: 1000 });
    });

    it("keeps a newer share's row when an older share's step removes its own", async () => {
        const threadId = await newThread();

        await share(threadId);

        const [row] = await sharesOf(threadId);
        const older = { organizationId: ORG, shareId: "older-share", threadId };

        // The older share's marker is not the thread's: its step writes nothing and removes nothing of the newer share's row.
        await run(async (ctx) => await ctx.runMutation(finishOrgShare, older as never));

        const [after] = await sharesOf(threadId);

        expect(after.shareId).toBe(row.shareId);
    });
});

describe("a full page of a share job stays within a Worker invocation's 50 D1 statements", () => {
    const BUDGET = 25;

    it("holds for the daily sweep, with an organization and an owner to look up per share", async () => {
        const threads = await run(async (ctx) => {
            const made: { organizationId: string; ownerId: string; threadId: string }[] = [];

            for (let index = 0; index < SWEEP_PAGE; index += 1) {
                const ownerId = `sweep-owner-${String(index)}`;
                const organizationId = (await ctx.db.insert("organization", { createdAt: 0, name: `O${String(index)}`, slug: `o-${String(index)}` })) as string;
                const threadId = await insertThread(ctx.db, { createdBy: ownerId, organizationId, status: "active", title: "T", userId: ownerId });

                await ctx.db.insert("threadShares", {
                    organizationId,
                    orgPermission: "read",
                    orgSharedAt: 0,
                    ownerId,
                    revision: 1,
                    shareId: "legacy",
                    threadId,
                    updatedAt: 0,
                });
                made.push({ organizationId, ownerId, threadId });
            }

            return made;
        });
        const { cost } = await measureDb(async () => await run(async (ctx) => await ctx.runMutation(sweepOrphanedOrganizationShares, {})));

        expect(cost.global).toBeLessThanOrEqual(BUDGET);
        const left = await Promise.all(threads.map(async ({ threadId }) => await sharesOf(threadId)));

        expect(left.flat()).toHaveLength(0);
    });

    const seedFullPage = async (organizationId: string, rows = ERASE_PAGE) =>
        await run(async (ctx) => {
            for (let index = 0; index < rows; index += 1) {
                const ownerId = `page-owner-${organizationId}-${String(index)}`;
                const threadId = await insertThread(ctx.db, { createdBy: ownerId, organizationId, status: "active", title: "T", userId: ownerId });

                await ctx.db.insert("threadShares", {
                    organizationId,
                    orgPermission: "read",
                    orgSharedAt: 0,
                    ownerId,
                    revision: 1,
                    shareId: "s",
                    threadId,
                    updatedAt: 0,
                });
            }
        });

    it("holds for the member prune, on a full page of owners who left", async () => {
        await seedFullPage("org-prune", PRUNE_PAGE + 3);

        const { cost } = await measureDb(async () => await run(async (ctx) => await ctx.runMutation(pruneOrganizationShares, { organizationId: "org-prune" })));

        expect(cost.global).toBeLessThanOrEqual(BUDGET);
        // One page: the rest wait for the next run.
        expect(await countShares("org-prune")).toBe(3);
    });

    it("holds for an organization's erase, on a page of its own", async () => {
        await seedFullPage("org-erase");

        const { cost } = await measureDb(async () => await run(async (ctx) => await ctx.runMutation(eraseOrganizationShares, { organizationId: "org-erase" })));

        expect(cost.global).toBeLessThanOrEqual(BUDGET);
        expect(await countShares("org-erase")).toBe(0);
    });

    it("holds for a full page of the field sweep, each field with a stale row to delete", async () => {
        await run(async (ctx) => {
            for (let index = 0; index < FIELD_PAGE; index += 1) {
                const threadId = await insertThread(ctx.db, {
                    createdBy: OWNER,
                    organizationId: ORG,
                    orgSharedWith: ORG,
                    orgShareId: `${String(Date.now() - SHARE_GRACE_MS - 60_000)}.f${String(index)}`,
                    status: "active",
                    title: "T",
                    userId: OWNER,
                });

                await ctx.db.insert("threadShares", {
                    organizationId: ORG,
                    orgPermission: "read",
                    orgSharedAt: 0,
                    ownerId: OWNER,
                    revision: 1,
                    shareId: "stale",
                    threadId,
                    updatedAt: 0,
                });
            }
        });

        const { cost } = await measureDb(async () => await run(async (ctx) => await ctx.runMutation(sweepOrgSharedFields, {})));

        expect(cost.global).toBeLessThanOrEqual(BUDGET);
    });
});

describe("a share only reaches the row once its field has committed", () => {
    it("leaves no row, and schedules no row step, when the transaction fails after the field was written", async () => {
        const threadId = await newThread();

        await expect(
            run(async (ctx) => {
                await writeOrgShare(ctx, threadId as never, ORG);

                throw new Error("the commit failed");
            }),
        ).rejects.toThrow("the commit failed");

        expect(await fieldOf(threadId)).toBeUndefined();
        expect(await sharesOf(threadId)).toHaveLength(0);
        expect(harness.scheduler.list().filter((job: any) => job.functionPath === "agent_org_share_jobs:finishOrgShare")).toHaveLength(0);
    });

    it("schedules the row step with the committed field, and writes the row only for the marker the field carries", async () => {
        const threadId = await newThread();

        await as(OWNER).mutation(setThreadOrgShare as never, { share: true, threadId } as never);

        const jobs = harness.scheduler.list().filter((job: any) => job.functionPath === "agent_org_share_jobs:finishOrgShare");

        expect(jobs).toHaveLength(1);
        expect(await sharesOf(threadId)).toHaveLength(0);

        // Unshared before the job ran: the job finds another marker (none), and writes nothing.
        await share(threadId, false);
        await run(async (ctx) => await ctx.runMutation(finishOrgShare, jobs[0]?.args as never));
        expect(await sharesOf(threadId)).toHaveLength(0);
        expect(await fieldOf(threadId)).toBeUndefined();
    });
});

describe("a chat being deleted for good", () => {
    it("stops being shared on the first page of the purge, not the last", async () => {
        const threadId = await newThread();

        await run(async (ctx) => {
            for (let order = 0; order < 3; order += 1) {
                await ctx.db.insert("messages", { order, status: "success", stepOrder: 0, text: "m", threadId, tool: false, userId: OWNER });
            }
        });
        await share(threadId);

        const first = await run(async (ctx) => await ctx.runMutation(deletePageForThreadId, { limit: 1, threadId }));

        expect(first.isDone).toBe(false);
        expect(await sharesOf(threadId)).toHaveLength(0);
        expect(await fieldOf(threadId)).toBeUndefined();
    });
});
