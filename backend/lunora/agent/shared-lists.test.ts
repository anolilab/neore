/**
 * The two lists of chats shared with the caller (`shared-lists.ts`, procedures `listThreadsSharedWithMe` and
 * `listOrganizationSharedThreads`): who is listed, what a row carries, that every row opens, and what a page costs.
 *
 * Procedures run as the caller (`withIdentity`). The session mock below gives each user the organization the test names, as the builder
 * would after its own member read (`resolveActiveMembership`); that read is therefore not in the statement counts, and a user whose
 * member row is deleted keeps claiming the organization, so the list's OWN membership read is what refuses.
 */
import type { lunoraTest } from "@lunora/testing";
import { lunoraTest as createHarness } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { measureDb } from "../../test/db-cost";
import { listOrganizationSharedThreads, listThreadsSharedWithMe, setThreadOrgShare } from "../chat/sharing";
import schema from "../schema";
import { ensureShareCard } from "./share-card";
import { drainThreadShareRows } from "./org-share-jobs";
import { syncShareCard } from "./share-card-jobs";
import { createThreadInvite as createInvite } from "./sharing";
import { enableThreadLock } from "./thread-lock";
import { updateThread } from "./threads";
import { insertThread } from "./table-writes";
import { resolveThreadReadAccess } from "./thread-read-access";

// The harness gives a trigger no scheduler (`share-card-triggers.harness.ts`).
vi.mock("./share-card-triggers", async (importOriginal) => {
    const { withoutScheduler } = await import("./share-card-triggers.harness");

    return withoutScheduler(await importOriginal());
});

const { organizationOf, sessionFrom } = vi.hoisted(() => {
    const organizations = new Map<string, string>();

    return {
        organizationOf: organizations,
        sessionFrom: async (context: { auth: { userId?: string | null } }) => {
            const { userId } = context.auth;
            const organizationId = userId ? organizations.get(userId) : undefined;

            return userId
                ? {
                      activeOrganization: organizationId ? { id: organizationId, name: "Org", role: "member", slug: null } : null,
                      id: userId,
                      isAdmin: false,
                      userId,
                  }
                : null;
        },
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

/** The one instant every fixture and every run uses: expiry, "joined before the share" and ordering never ride on how long a test took. */
const NOW = 1_800_000_000_000;
const SECOND = 1000;
const byText = (a: string, b: string): number => a.localeCompare(b);

let harness: ReturnType<typeof lunoraTest>;
let ORG = "";
let OTHER_ORG = "";
let ME = "";
let OWNER = "";
let OWNER_TWO = "";
let STRANGER = "";

const as = (userId: string) => harness.withIdentity({ userId } as never);
const run = <T>(body: (ctx: any) => Promise<T>): Promise<T> => harness.run(body as never);

const addUser = async (name: string, image?: string): Promise<string> =>
    (await run(
        async (ctx) =>
            await ctx.db.insert("user", {
                createdAt: 0,
                email: `${name}-${String(Math.random())}@example.com`,
                emailVerified: true,
                name,
                updatedAt: 0,
                ...(image && { image }),
            }),
    )) as string;

const addMember = async (userId: string, organizationId = ORG, createdAt = 0) =>
    await run(async (ctx) => await ctx.db.insert("member", { createdAt, organizationId, role: "member", userId }));

const dropMember = async (userId: string, organizationId = ORG) =>
    await run(async (ctx) => {
        const row = await ctx.db.member.findFirst({ where: { organizationId, userId } });

        await ctx.db.delete("member", row._id);
    });

const newThread = async (userId: string, extra: Record<string, unknown> = {}): Promise<string> =>
    await run(
        async (ctx) =>
            await insertThread(ctx.db, {
                createdBy: userId,
                mode: "text",
                organizationId: ORG,
                status: "active",
                title: "Plans",
                updatedAt: NOW,
                userId,
                ...extra,
            }),
    );

const grant = async (threadId: string, userId: string, extra: Record<string, unknown> = {}, ownerId = OWNER) =>
    await run(
        async (ctx) => await ctx.db.insert("threadAccess", { grantedAt: NOW, grantedBy: ownerId, ownerId, permission: "read", threadId, userId, ...extra }),
    );

/** The chat's card, made by the real writer (`ensureShareCard`): a locked chat's holds no title because the writer leaves it off. */
const makeCard = async (threadId: string) =>
    await run(async (ctx) => await ensureShareCard({ db: ctx.db, now: Date.now() }, await ctx.db.get("threads", threadId)));

const shareWithOrg = async (threadId: string, userId = OWNER, on = true) =>
    await as(userId).mutation(setThreadOrgShare as never, { share: on, threadId } as never);

/** A share row with no field on the thread: what a share whose shard commit failed leaves behind. */
const orphanShare = async (threadId: string, ownerId = OWNER, orgSharedAt = NOW) =>
    await run(
        async (ctx) =>
            await ctx.db.insert("threadShares", {
                organizationId: ORG,
                orgPermission: "read",
                orgSharedAt,
                ownerId,
                shareId: `${String(orgSharedAt)}.${String(Math.random())}`,
                threadId,
            }),
    );

const sharedWithMe = async (userId = ME, args: Record<string, unknown> = {}): Promise<any> =>
    await as(userId).query(listThreadsSharedWithMe as never, args as never);
const orgShared = async (userId = ME, args: Record<string, unknown> = {}): Promise<any> =>
    await as(userId).query(listOrganizationSharedThreads as never, args as never);
/** The rows of the organization list, and of a list's page, read as a value (never a member of an await). */
const orgRows = async (userId = ME, args: Record<string, unknown> = {}): Promise<any[]> => {
    const answer = await orgShared(userId, args);

    return answer.page;
};
const idsOf = (answer: { page: { threadId: string }[] }): string[] => answer.page.map((row) => row.threadId);

/** Follows the cursor to the end, as the web does; returns every page. */
const allPages = async (list: typeof sharedWithMe, userId: string, limit: number): Promise<any[]> => {
    const pages: any[] = [];
    let cursor: string | null = null;

    for (let guard = 0; guard < 200; guard += 1) {
        const page: any = await list(userId, { ...(cursor !== null && { cursor }), limit });

        pages.push(page);

        if (page.isDone) {
            return pages;
        }

        cursor = page.continueCursor;
    }

    throw new Error("the list never finished");
};

const opens = async (threadId: string, userId: string) =>
    await run(async (ctx) => await resolveThreadReadAccess(ctx, threadId as never, userId, null, { primary: true }));

beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    process.env.STORAGE_SIGNING_SECRET = "test-storage-signing-secret";
    harness = createHarness(schema as never);
    organizationOf.clear();
    ORG = (await run(async (ctx) => await ctx.db.insert("organization", { createdAt: 0, name: "Org", slug: "org" }))) as string;
    OTHER_ORG = (await run(async (ctx) => await ctx.db.insert("organization", { createdAt: 0, name: "Other", slug: "other" }))) as string;
    ME = await addUser("Me");
    OWNER = await addUser("Olivia", "https://example.com/olivia.png");
    OWNER_TWO = await addUser("Otto");
    STRANGER = await addUser("Stranger");

    for (const userId of [ME, OWNER, OWNER_TWO]) {
        await addMember(userId);
    }

    organizationOf.set(ME, ORG);
});

afterEach(() => {
    harness.close();
    vi.useRealTimers();
});

describe("listThreadsSharedWithMe", () => {
    it("lists the caller's live grants, each row exactly the allow-list, and never another grantee's", async () => {
        const titled = await newThread(OWNER, { lastReplyAt: NOW - 5 * SECOND, title: "Roadmap" });
        const bare = await newThread(OWNER_TWO, { title: "Notes" });
        const others = await newThread(OWNER);

        await makeCard(titled);
        await grant(titled, ME, { expiresAt: NOW + 60 * SECOND, grantedAt: NOW - SECOND, permission: "write" });
        // No card: shared before cards, or the card write failed.
        await grant(bare, ME, { grantedAt: NOW - 2 * SECOND }, OWNER_TWO);
        // Somebody else's grant on a chat of the same owner, and the owner's own other grantee.
        await grant(others, STRANGER);
        await grant(titled, STRANGER);

        const answer = await sharedWithMe();

        expect(answer).toEqual({
            continueCursor: null,
            isDone: true,
            page: [
                {
                    expiresAt: NOW + 60 * SECOND,
                    lastActivityAt: NOW - 5 * SECOND,
                    owner: { image: "https://example.com/olivia.png", name: "Olivia" },
                    ownerId: OWNER,
                    permission: "write",
                    threadId: titled,
                    title: "Roadmap",
                    via: "invite",
                },
                { owner: { name: "Otto" }, ownerId: OWNER_TWO, permission: "read", threadId: bare, via: "invite" },
            ],
        });
        // The allow-list, on the response itself: a row with everything, and one with no card.
        expect(Object.keys(answer.page[0]).toSorted(byText)).toEqual([
            "expiresAt",
            "lastActivityAt",
            "owner",
            "ownerId",
            "permission",
            "threadId",
            "title",
            "via",
        ]);
        expect(Object.keys(answer.page[1]).toSorted(byText)).toEqual(["owner", "ownerId", "permission", "threadId", "via"]);
        expect(Object.keys(answer.page[0].owner).toSorted(byText)).toEqual(["image", "name"]);
        expect(JSON.stringify(answer)).not.toContain(STRANGER);
        expect(JSON.stringify(answer)).not.toContain("@example.com");
    });

    it("leaves out an expired grant, one being deleted, and a grantee's own others, and keeps one that ends exactly now", async () => {
        const [live, endsNow, expired, tombstoned] = [await newThread(OWNER), await newThread(OWNER), await newThread(OWNER), await newThread(OWNER)];

        await grant(live, ME, { grantedAt: NOW - 1 });
        await grant(endsNow, ME, { expiresAt: NOW, grantedAt: NOW - 2 });
        await grant(expired, ME, { expiresAt: NOW - 1 });
        await grant(tombstoned, ME, { revision: -3 });

        expect(idsOf(await sharedWithMe())).toEqual([live, endsNow]);

        // A grant whose copy is tombstoned beside a live one lists the chat once.
        await grant(live, ME, { revision: -1 });
        await grant(live, ME, { grantedAt: NOW - 3 });
        expect(idsOf(await sharedWithMe())).toEqual([live, endsNow]);
    });

    it("shows no title for a locked chat, because the card the writer made holds none", async () => {
        const locked = await newThread(OWNER, { lockedAt: NOW, title: "Secret plans" });

        await makeCard(locked);
        await grant(locked, ME);

        const answer = await sharedWithMe();

        expect(answer.page).toHaveLength(1);
        expect(Object.keys(answer.page[0]).toSorted(byText)).toEqual(["lastActivityAt", "owner", "ownerId", "permission", "threadId", "via"]);
        expect(JSON.stringify(answer)).not.toContain("Secret plans");
    });

    it("takes a card only from the chat's own owner", async () => {
        const threadId = await newThread(OWNER, { title: "Mine" });

        await run(
            async (ctx) => await ctx.db.insert("threadShareCards", { lastActivityAt: NOW, ownerId: OWNER_TWO, threadId, title: "Forged", updatedAt: NOW }),
        );
        await grant(threadId, ME);

        expect(JSON.stringify(await sharedWithMe())).not.toContain("Forged");
    });

    it("pages past one page without skipping or repeating a row, clamps the page size, and keeps one row per chat", async () => {
        const threads: string[] = [];

        for (let index = 0; index < 105; index += 1) {
            threads.push(await newThread(OWNER));
        }

        // Each grant has its own time (the newest first), so the order does not depend on how ids sort; the chat given twice has its second
        // grant right behind the first, inside the first page of 100.
        for (const [index, threadId] of threads.entries()) {
            await grant(threadId, ME, { grantedAt: NOW - (index + 1) * 10 });
        }

        await grant(threads[0]!, ME, { grantedAt: NOW - 15 });

        const pages = await allPages(sharedWithMe, ME, 40);
        // The order is the list's own: newest grant first. Each page is the next 40 grants, one row per chat.
        const grants = await run(async (ctx) => {
            const { page } = await ctx.db.threadAccess.findMany({ limit: 500, where: { userId: ME } });

            return page.toSorted((a: any, b: any) => b.grantedAt - a.grantedAt);
        });
        const expected = [grants.slice(0, 40), grants.slice(40, 80), grants.slice(80)].map((slice: any[]) => [...new Set(slice.map((row) => row.threadId))]);

        expect(grants).toHaveLength(106);
        expect(pages.map((page) => idsOf(page))).toEqual(expected);
        expect(pages.map((page) => page.isDone)).toEqual([false, false, true]);

        const clamped = await sharedWithMe(ME, { limit: 500 });

        // 100 grants are read, two of them copies of one chat: 99 rows, and the page is not the last.
        expect(clamped.page).toHaveLength(99);
        expect(clamped.isDone).toBe(false);
    });

    it("costs at most 7 statements on the largest page, 100 chats of 100 different owners", async () => {
        for (let index = 0; index < 100; index += 1) {
            const owner = await addUser(`owner-${String(index)}`);
            const threadId = await newThread(owner);

            await makeCard(threadId);
            await grant(threadId, ME, {}, owner);
        }

        const { cost, result } = await measureDb(async () => await sharedWithMe(ME, { limit: 100 }));

        expect(result.page).toHaveLength(100);
        // One read of the grants, a card read per 25 chats (4), an owner read per 50 people (2): inside the plan of 25 per page.
        expect(cost.byTable["threadAccess"]).toBe(1);
        expect(cost.byTable["threadShareCards"]).toBe(4);
        expect(cost.byTable["user"]).toBe(2);
        expect(cost.global).toBe(7);
        expect(cost.global).toBeLessThanOrEqual(25);
    });

    it("lists only rows that open for the caller, at the level the row names", async () => {
        const read = await newThread(OWNER);
        const write = await newThread(OWNER_TWO);

        await grant(read, ME, { grantedAt: NOW - 1 });
        await grant(write, ME, { permission: "write" }, OWNER_TWO);

        const { page } = await sharedWithMe();

        expect(page).toHaveLength(2);

        for (const row of page) {
            const access = await opens(row.threadId, ME);

            expect(access).toMatchObject({ kind: "full", permission: row.permission, via: "grant" });
        }
    });
});

describe("listOrganizationSharedThreads", () => {
    it("lists a member's shares with the card's title, exactly the allow-list, and never the caller's own chats", async () => {
        const theirs = await newThread(OWNER, { lastReplyAt: NOW - SECOND, title: "Handbook" });
        const bare = await newThread(OWNER_TWO);
        const mine = await newThread(ME, { title: "My own" });

        await shareWithOrg(theirs);
        await shareWithOrg(bare, OWNER_TWO);
        await shareWithOrg(mine, ME);
        await run(async (ctx) => {
            const card = await ctx.db.threadShareCards.findFirst({ where: { threadId: bare } });

            await ctx.db.delete("threadShareCards", card._id);
        });

        const answer = await orgShared();

        expect(answer.isDone).toBe(true);
        expect(answer.page).toHaveLength(2);

        const byId = new Map(answer.page.map((row: any) => [row.threadId, row]));

        expect(byId.get(theirs)).toEqual({
            lastActivityAt: NOW - SECOND,
            owner: { image: "https://example.com/olivia.png", name: "Olivia" },
            ownerId: OWNER,
            permission: "read",
            threadId: theirs,
            title: "Handbook",
            via: "organization",
        });
        // No card: no title and no time; the web words a fallback.
        expect(byId.get(bare)).toEqual({ owner: { name: "Otto" }, ownerId: OWNER_TWO, permission: "read", threadId: bare, via: "organization" });
        expect(Object.keys(byId.get(theirs) as object).toSorted(byText)).toEqual([
            "lastActivityAt",
            "owner",
            "ownerId",
            "permission",
            "threadId",
            "title",
            "via",
        ]);
        expect(byId.has(mine)).toBe(false);
        expect(JSON.stringify(answer)).not.toContain("@example.com");
    });

    it("takes the organization from the session alone: no active organization, or a non-member, gets nothing", async () => {
        const threadId = await newThread(OWNER);

        await shareWithOrg(threadId);

        // No active organization.
        organizationOf.delete(ME);
        expect(await orgShared()).toEqual({ continueCursor: null, isDone: true, page: [] });

        // A session that names an organization its user is not a member of (a revoked membership the session outlives).
        organizationOf.set(STRANGER, ORG);
        expect(await orgRows(STRANGER)).toEqual([]);
        // An argument naming the organization changes nothing: the input has no such field.
        expect(await orgRows(STRANGER, { organizationId: ORG })).toEqual([]);
    });

    it("lists nothing for a member who left, whatever the session still claims", async () => {
        await shareWithOrg(await newThread(OWNER));
        expect(await orgRows()).toHaveLength(1);

        await dropMember(ME);

        expect(await orgRows()).toEqual([]);
    });

    it("lists nothing of an owner who left, and nothing of one who rejoined after the share", async () => {
        const left = await newThread(OWNER);
        const rejoined = await newThread(OWNER_TWO);

        await shareWithOrg(left);
        await shareWithOrg(rejoined, OWNER_TWO);
        expect(await orgRows()).toHaveLength(2);

        await dropMember(OWNER);
        expect(idsOf(await orgShared())).toEqual([rejoined]);

        // Rejoined later: the member row is new, so the earlier share is not revived. At the share's own instant counts as after.
        await dropMember(OWNER_TWO);
        await addMember(OWNER_TWO, ORG, NOW);
        expect(await orgRows()).toEqual([]);

        // A share made after the rejoin is listed again.
        vi.setSystemTime(NOW + SECOND);
        await shareWithOrg(await newThread(OWNER_TWO), OWNER_TWO);
        expect(await orgRows()).toHaveLength(1);
    });

    it("lists nothing of another organization, and not the same chat twice after a re-share", async () => {
        await addMember(OWNER_TWO, OTHER_ORG);

        const elsewhere = await newThread(OWNER_TWO, { organizationId: OTHER_ORG });
        const resh = await newThread(OWNER);

        await shareWithOrg(elsewhere, OWNER_TWO);
        await shareWithOrg(resh);
        vi.setSystemTime(NOW + SECOND);
        await shareWithOrg(resh);

        // Two rows for the chat (the earlier one lingers until the sweep); one listed.
        expect(idsOf(await orgShared())).toEqual([resh]);
    });

    it("pages past one page without skipping or repeating a row, and clamps the page size", async () => {
        const threads: string[] = [];

        for (let index = 0; index < 55; index += 1) {
            threads.push(await newThread(OWNER));
        }

        // Each share at its own (pinned) second, so the order does not depend on how ids sort.
        for (const [index, threadId] of threads.entries()) {
            vi.setSystemTime(NOW + index * SECOND);
            await shareWithOrg(threadId);
        }

        const pages = await allPages(orgShared, ME, 20);
        const shares = await run(async (ctx) => {
            const { page } = await ctx.db.threadShares.findMany({ limit: 500, where: { organizationId: ORG } });

            return page.toSorted((a: any, b: any) => b.orgSharedAt - a.orgSharedAt);
        });

        expect(shares).toHaveLength(55);
        expect(pages.map((page) => idsOf(page))).toEqual(
            [shares.slice(0, 20), shares.slice(20, 40), shares.slice(40)].map((slice: any[]) => slice.map((row) => row.threadId)),
        );
        expect(pages.map((page) => page.isDone)).toEqual([false, false, true]);
        expect(await orgRows(ME, { limit: 500 })).toHaveLength(50);
    });

    it("costs at most 6 statements on the largest page, 50 shares of 50 different owners", async () => {
        for (let index = 0; index < 50; index += 1) {
            const owner = await addUser(`owner-${String(index)}`);
            const threadId = await newThread(owner);

            await addMember(owner);
            await orphanShare(threadId, owner);
            await makeCard(threadId);
        }

        const { cost, result } = await measureDb(async () => await orgShared(ME, { limit: 50 }));

        expect(result.page).toHaveLength(50);
        // The shares (1), the caller's member row and the owners' rows (2), a card read per 25 chats (2), an owner read per 50 people (1).
        expect(cost.byTable["threadShares"]).toBe(1);
        expect(cost.byTable["member"]).toBe(2);
        expect(cost.byTable["threadShareCards"]).toBe(2);
        expect(cost.byTable["user"]).toBe(1);
        expect(cost.global).toBe(6);
        expect(cost.global).toBeLessThanOrEqual(25);
    });

    it("lists only rows that open for the caller, at read, through the organization", async () => {
        const first = await newThread(OWNER);
        const second = await newThread(OWNER_TWO);

        await shareWithOrg(first);
        await shareWithOrg(second, OWNER_TWO);

        const { page } = await orgShared();

        expect(page).toHaveLength(2);

        for (const row of page) {
            expect(await opens(row.threadId, ME)).toMatchObject({ kind: "full", permission: row.permission, via: row.via });
        }
    });

    /** A share whose shard commit failed: the row and a titled card are in D1, the chat has no field and no card gate. */
    const staleShareWithCard = async (extra: Record<string, unknown> = {}): Promise<string> => {
        const threadId = await newThread(OWNER, { title: "Quarterly numbers", ...extra });

        await orphanShare(threadId);
        await run(
            async (ctx) =>
                await ctx.db.insert("threadShareCards", { lastActivityAt: NOW, ownerId: OWNER, threadId, title: "Quarterly numbers", updatedAt: NOW }),
        );

        return threadId;
    };
    const rowsOf = async (table: "threadShareCards" | "threadShares", threadId: string): Promise<number> =>
        await run(async (ctx) => {
            const { page } = await ctx.db[table].findMany({ where: { threadId } });

            return page.length;
        });

    it("may list a share whose field never committed, and opening it is refused: the row shows nothing beyond the owner and the chat's card", async () => {
        const threadId = await newThread(OWNER, { title: "Never shared" });

        // A share row with no field on the chat, and no card: the share's insert survived, its shard commit did not.
        await orphanShare(threadId);

        const page = await orgRows();

        expect(page).toEqual([
            { owner: { image: "https://example.com/olivia.png", name: "Olivia" }, ownerId: OWNER, permission: "read", threadId, via: "organization" },
        ]);
        expect(await opens(threadId, ME)).toBeNull();
    });

    it("ends a stale share row and its titled card when the owner then locks the chat", async () => {
        const threadId = await staleShareWithCard();

        // Before the lock the stale row is listed, with the card's title, and opening is refused.
        expect(JSON.stringify(await orgRows())).toContain("Quarterly numbers");
        expect(await opens(threadId, ME)).toBeNull();

        await as(OWNER).mutation(enableThreadLock as never, { passcode: "passcode-1", threadId } as never);

        expect(await orgRows()).toEqual([]);
        expect(await rowsOf("threadShares", threadId)).toBe(0);
        expect(await rowsOf("threadShareCards", threadId)).toBe(0);
    });

    it("ends a stale share row when the owner refiles the chat under another organization, and lists no title meanwhile", async () => {
        const threadId = await staleShareWithCard();

        expect(JSON.stringify(await orgRows())).toContain("Quarterly numbers");

        await run(async (ctx) => await ctx.runMutation(updateThread, { patch: { organizationId: OTHER_ORG }, threadId } as never));

        expect(await orgRows()).toEqual([]);
        expect(await rowsOf("threadShares", threadId)).toBe(0);
    });

    it("lists a row only if it opens, or lists it with no field-dependent content and is refused on open (every state of a share)", async () => {
        const live = await newThread(OWNER_TWO);

        await shareWithOrg(live, OWNER_TWO);

        const ended = await newThread(OWNER);
        const stale = await staleShareWithCard();
        const refiled = await newThread(OWNER, { title: "Refiled" });

        await shareWithOrg(refiled);
        // Refiled under another organization without the revoke running (a stale marker): the row remains.
        await run(async (ctx) => await ctx.db.patch("threads", refiled, { organizationId: OTHER_ORG }));
        await shareWithOrg(ended);
        await shareWithOrg(ended, OWNER, false);

        const rows = await orgRows();
        const refused: string[] = [];

        for (const row of rows) {
            const access = await opens(row.threadId, ME);

            if (access === null) {
                refused.push(row.threadId);
            } else {
                expect(access).toMatchObject({ kind: "full", permission: "read", via: "organization" });
            }
        }

        // Exactly the chats that were never shared on the shard, or filed elsewhere since, are listed and refused; an ended share is not listed.
        expect(rows.map((row) => row.threadId).toSorted(byText)).toEqual([live, refiled, stale].toSorted(byText));
        expect(refused.toSorted(byText)).toEqual([refiled, stale].toSorted(byText));
    });

    it("shows no title for a chat that is locked, since its card holds none", async () => {
        const locked = await newThread(OWNER, { lockedAt: NOW, title: "Secret plans" });

        await makeCard(locked);
        await orphanShare(locked);

        const answer = await orgShared();

        expect(answer.page).toHaveLength(1);
        expect(Object.keys(answer.page[0]).toSorted(byText)).toEqual(["lastActivityAt", "owner", "ownerId", "permission", "threadId", "via"]);
        expect(JSON.stringify(answer)).not.toContain("Secret plans");
    });
});

describe("rows that share a time", () => {
    /** The list's own order: newest first, then the engine's tie-break, newest created and then highest id. */
    const byListOrder = (time: string) => (a: any, b: any) => b[time] - a[time] || b._creationTime - a._creationTime || (a._id < b._id ? 1 : -1);

    it("pages grants made at one instant one row at a time without skipping or repeating", async () => {
        const threads: string[] = [];

        for (let index = 0; index < 7; index += 1) {
            threads.push(await newThread(OWNER));
            await grant(threads[index]!, ME, { grantedAt: NOW - SECOND });
        }

        const grants = await run(async (ctx) => {
            const { page } = await ctx.db.threadAccess.findMany({ limit: 50, where: { userId: ME } });

            return page;
        });
        const expected = grants.toSorted(byListOrder("grantedAt")).map((row: any) => row.threadId);
        const pages = await allPages(sharedWithMe, ME, 1);

        expect(pages.flatMap((page) => idsOf(page))).toEqual(expected);
    });

    it("pages shares made at one instant without skipping or repeating", async () => {
        for (let index = 0; index < 7; index += 1) {
            await shareWithOrg(await newThread(OWNER));
        }

        const shares = await run(async (ctx) => {
            const { page } = await ctx.db.threadShares.findMany({ limit: 50, where: { organizationId: ORG } });

            return page;
        });
        const expected = shares.toSorted(byListOrder("orgSharedAt")).map((row: any) => row.threadId);
        const pages = await allPages(orgShared, ME, 2);

        expect(new Set(shares.map((row: any) => row.orgSharedAt)).size).toBe(1);
        expect(pages.flatMap((page) => idsOf(page))).toEqual(expected);
    });
});

describe("share rows that outlive their field", () => {
    const staleRows = async (threadId: string, count: number) => {
        for (let index = 0; index < count; index += 1) {
            await orphanShare(threadId, OWNER, NOW - (index + 1) * SECOND);
        }
    };
    const rowCount = async (threadId: string): Promise<number> =>
        await run(async (ctx) => {
            const { page } = await ctx.db.threadShares.findMany({ limit: 100, where: { threadId } });

            return page.length;
        });
    const drainJobs = () => harness.scheduler.list().filter((job) => job.functionPath?.includes("drainThreadShareRows") === true);
    const refile = async (threadId: string) =>
        await run(async (ctx) => await ctx.runMutation(updateThread, { patch: { organizationId: OTHER_ORG }, threadId } as never));

    it("drains the rest of a refiled chat's twelve historical share rows, and the old organization's list never shows its title once it has", async () => {
        const threadId = await newThread(OWNER, { title: "Quarterly numbers" });

        await staleRows(threadId, 12);
        await run(
            async (ctx) =>
                await ctx.db.insert("threadShareCards", { lastActivityAt: NOW, ownerId: OWNER, threadId, title: "Quarterly numbers", updatedAt: NOW }),
        );

        await refile(threadId);

        // The inline pass ends one page of rows; two are left, and the continuation (queued by the refile) ends them.
        expect(await rowCount(threadId)).toBe(2);
        expect(drainJobs()).toHaveLength(1);
        await run(async (ctx) => await ctx.runMutation(drainThreadShareRows, { threadId } as never));
        expect(await rowCount(threadId)).toBe(0);
        expect(await orgRows()).toEqual([]);
    });

    it("queues no drain when the refile's page of rows was not full: a chat with few rows or none", async () => {
        const few = await newThread(OWNER);
        const never = await newThread(OWNER);

        await staleRows(few, 3);
        await refile(few);
        await refile(never);

        expect(await rowCount(few)).toBe(0);
        expect(drainJobs()).toEqual([]);
    });

    it("deletes nothing when the chat is no longer on the shard that runs the drain, so a merge's destination keeps its current row", async () => {
        const threadId = await newThread(OWNER);

        await staleRows(threadId, 12);
        await refile(threadId);
        expect(await rowCount(threadId)).toBe(2);

        // The chat moved to another shard (an account merge) before the drain ran: this shard holds no chat, the rows are the destination's.
        await run(async (ctx) => await ctx.db.delete("threads", threadId));
        await run(async (ctx) => await ctx.runMutation(drainThreadShareRows, { threadId } as never));

        expect(await rowCount(threadId)).toBe(2);
    });

    it("drains the rest of a locked chat's share rows past the lock's own page, so the organization's list returns nothing for it", async () => {
        const threadId = await newThread(OWNER, { title: "Board minutes" });

        await staleRows(threadId, 25);
        await run(
            async (ctx) => await ctx.db.insert("threadShareCards", { lastActivityAt: NOW, ownerId: OWNER, threadId, title: "Board minutes", updatedAt: NOW }),
        );

        await as(OWNER).mutation(enableThreadLock as never, { passcode: "passcode-1", threadId } as never);

        expect(await rowCount(threadId)).toBe(15);
        expect(drainJobs()).toHaveLength(1);

        // Each run ends a page and queues the next while a full page was read: 15 -> 5 -> 0.
        for (let round = 0; round < 2; round += 1) {
            await run(async (ctx) => await ctx.runMutation(drainThreadShareRows, { threadId } as never));
        }

        expect(await rowCount(threadId)).toBe(0);
        expect(await orgRows()).toEqual([]);
    });

    it("keeps the card of a locked chat that a pending invite still references, with its title off, and gives the title back on unlock", async () => {
        const threadId = await newThread(OWNER, { title: "Offsite plan" });

        await run(
            async (ctx) =>
                await ctx.runMutation(createInvite, {
                    expiresAt: NOW + 60 * SECOND,
                    invitedBy: OWNER,
                    invitedEmail: "invitee@example.com",
                    inviteToken: "token-1",
                    ownerId: OWNER,
                    permission: "read",
                    threadId,
                } as never),
        );

        const card = async () => await run(async (ctx) => await ctx.db.threadShareCards.findFirst({ where: { threadId } }));
        const titleOfCard = async () => {
            const found = await card();

            return found?.title;
        };

        expect(await titleOfCard()).toBe("Offsite plan");

        await as(OWNER).mutation(enableThreadLock as never, { passcode: "passcode-1", threadId } as never);

        const locked = await card();

        expect(locked).not.toBeNull();
        expect(locked.title).toBeUndefined();
        const thread = await run(async (ctx) => await ctx.db.get("threads", threadId));

        expect(thread.shareCard).toBeDefined();

        // Unlocked again (the passcode flow clears the field), the card's own sync brings the title back.
        await run(async (ctx) => await ctx.db.patch("threads", threadId, { lockedAt: null }));
        await run(async (ctx) => await ctx.runMutation(syncShareCard, { threadId } as never));
        expect(await titleOfCard()).toBe("Offsite plan");
    });

    it("locks a chat whose card still names the merged guest that made it, through the owner's own authority", async () => {
        const threadId = await newThread(OWNER, { title: "Moved over" });

        await orphanShare(threadId);
        await run(
            async (ctx) => await ctx.db.insert("threadShareCards", { lastActivityAt: NOW, ownerId: STRANGER, threadId, title: "Moved over", updatedAt: NOW }),
        );

        await as(OWNER).mutation(enableThreadLock as never, { passcode: "passcode-1", threadId } as never);

        expect(await run(async (ctx) => await ctx.db.threadShareCards.findFirst({ where: { threadId } }))).toBeNull();
        expect(await rowCount(threadId)).toBe(0);
    });
});

describe("duplicate member rows crowd the owners' read", () => {
    it("still lists the chats of owners whose own rows are few, and not the chat of an owner whose rows alone fill a page", async () => {
        const crowded = await addUser("Crowded");
        const crowdedThread = await newThread(crowded);
        const fine = await newThread(OWNER);
        const alsoFine = await newThread(OWNER_TWO);

        await addMember(crowded);
        await orphanShare(crowdedThread, crowded);
        await orphanShare(fine, OWNER);
        await orphanShare(alsoFine, OWNER_TWO);

        // More duplicate rows than one page of the combined read holds, so the page is full and any owner's rows may be missing from it.
        for (let index = 0; index < 60; index += 1) {
            await addMember(crowded, ORG, 0);
        }

        const rows = await orgRows();
        const listed = rows.map((row) => row.threadId);

        expect(listed.toSorted(byText)).toEqual([alsoFine, fine].toSorted(byText));
    });
});
