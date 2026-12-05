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

        // Every grant is made in the same millisecond: only the tie-break keeps the order stable across pages.
        for (const threadId of threads) {
            await grant(threadId, ME);
        }

        await grant(threads[0]!, ME);

        const pages = await allPages(sharedWithMe, ME, 40);
        const listed = pages.flatMap((page) => idsOf(page));

        expect(pages.length).toBeGreaterThan(2);
        expect(Math.max(...pages.map((page) => page.page.length))).toBeLessThanOrEqual(40);
        // Every chat is reached; the one with two grant rows may come on two pages (a row is kept once per page), which is why the web keys by chat.
        expect([...new Set(listed)].toSorted(byText)).toEqual(threads.toSorted(byText));
        expect(listed.length - new Set(listed).size).toBeLessThanOrEqual(1);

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

        // All shared in the same millisecond.
        for (const threadId of threads) {
            await shareWithOrg(threadId);
        }

        const pages = await allPages(orgShared, ME, 20);
        const listed = pages.flatMap((page) => idsOf(page));

        expect(pages).toHaveLength(3);
        expect(listed.toSorted(byText)).toEqual(threads.toSorted(byText));
        expect(new Set(listed).size).toBe(55);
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
        const listed = new Set(rows.map((row) => row.threadId));

        expect(listed.has(ended)).toBe(false);
        expect(listed.has(live)).toBe(true);

        for (const row of rows) {
            const access = await opens(row.threadId, ME);

            if (access === null) {
                // A stale row: refused on open, and it shows the owner and the chat's card only, never the permission of an open.
                expect([stale, refiled]).toContain(row.threadId);
            } else {
                expect(access).toMatchObject({ kind: "full", permission: "read", via: "organization" });
            }
        }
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
