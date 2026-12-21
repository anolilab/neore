/* eslint-disable unicorn/no-await-expression-member */
/**
 * Sharing a chat with its organization (`org-share.ts`, whose state table these tests walk) and ending the share: every refusal, and
 * every path that makes the chat or the membership go. Procedures run as the caller (`withIdentity`, no active organization in the
 * session). Admission (who may READ a shared chat) is `org-share-read.test.ts`.
 */
import { DatabaseSync } from "node:sqlite";

import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { cascadeDeleteUser } from "../auth/hooks";
import { pastChatsRefusal } from "../chat/lib/private-chat";
import { setThreadOrgShare } from "../chat/sharing";
import { isDeviceEligibleThread, loadEligibleThread } from "../devices/internal";
import { measureDb } from "../../test/db-cost";
import schema from "../schema";
import { ORG_SHARES_READ_BYTES } from "../gdpr/read-budget";
import { collectOrgSharesForExport, collectShareCardsForExport, eraseGrantRevisionsForUser, SHARE_CARDS_EXPORT_PAGE } from "./gdpr";
import { endShareForLock, revokeOrgShare, SHARE_GRACE_MS, writeOrgShare } from "./org-share";
import {
    ERASE_PAGE,
    eraseOrganizationShares,
    FIELD_PAGE,
    PRUNE_PAGE,
    pruneOrganizationShares,
    ROW_PAGE,
    SWEEP_PAGE,
    sweepOrgShareRows,
    sweepOrgSharedFields,
    sweepOrphanedOrganizationShares,
} from "./org-share-jobs";
import {
    CARD_PAGE,
    RECONCILE_PAGE,
    reconcileShareCards,
    reconcileShareCardsContinue,
    DISCOVER_PAGE,
    discoverShareCards,
    discoverShareCardsContinue,
    sweepShareCards,
    sweepShareCardsContinue,
    syncShareCard,
} from "./share-card-jobs";
import { CARD_TITLE_MAX, ensureShareCard } from "./share-card";
import { GRANT_PAGE_STATEMENTS } from "./grant-revision";
import { createThreadInvite as createInvite } from "./sharing";
import { insertThread } from "./table-writes";
import { _deletePageForUserId as deletePageForUserId } from "./users";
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

// The harness has no shard of its own: the sweeps that run on the owner's shard need to know whose.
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

// The harness gives a trigger no scheduler (`share-card-triggers.harness.ts`).
vi.mock("./share-card-triggers", async (importOriginal) => {
    const { withoutScheduler } = await import("./share-card-triggers.harness");

    return withoutScheduler(await importOriginal());
});

// `ensureShareCard` stays the real one; a test may make it fail once.
vi.mock("./share-card", async (importOriginal) => {
    const original = await importOriginal<typeof import("./share-card")>();

    return { ...original, ensureShareCard: vi.fn(original.ensureShareCard) };
});

const MEMBER_QUERY = /FROM\s+"?member"?/iu;
const LOCKED = "A locked chat cannot be shared. Unlock it first.";
const NOT_LIVE = "A deleted, temporary or stateless chat cannot be shared with an organization.";
/**
 * The one instant every fixture and every run of these tests uses. The server clock is pinned to it (only `Date`, so timers and
 * the harness's own waits are untouched): markers, rows and sweeps are all measured against `NOW`, so no age test depends on how
 * long the test took to run.
 */
const NOW = 1_800_000_000_000;
const OWNER = "org-owner";
const MEMBER = "org-member";
/** The organization every test shares under: a real row, since the sweep checks that an organization still exists. */
let ORG = "";

let harness: ReturnType<typeof lunoraTest>;

const as = (userId: string) => harness.withIdentity({ userId } as never);
const run = <T>(body: (ctx: any) => Promise<T>): Promise<T> => harness.run(body as never);

const addMember = async (userId: string, organizationId = ORG) =>
    await run(async (ctx) => await ctx.db.insert("member", { createdAt: 0, organizationId, role: "member", userId }));

const dropMember = async (userId: string, organizationId = ORG) =>
    await run(async (ctx) => {
        const row = await ctx.db.member.findFirst({ where: { organizationId, userId } });

        await ctx.db.delete("member", row._id);
    });

const newThread = async (extra: Record<string, unknown> = {}): Promise<string> =>
    await run(
        async (ctx) =>
            await insertThread(ctx.db, {
                createdBy: OWNER,
                mode: "text",
                organizationId: ORG,
                status: "active",
                title: "T",
                updatedAt: NOW,
                userId: OWNER,
                ...extra,
            }),
    );

const share = async (threadId: string, on = true, userId = OWNER) => await as(userId).mutation(setThreadOrgShare as never, { share: on, threadId } as never);

/** A marker, as `newShareMarker` makes one, `agoMs` old. */
const markerAged = (label: string, agoMs: number) => `${String(NOW - agoMs)}.${label}`;
const AGED = SHARE_GRACE_MS + 60_000;
const compareIds = (left: string, right: string) => left.localeCompare(right);

/** A share row written below the procedures: what a failed shard commit, an earlier share or a pruned row leaves around. */
const insertRow = async (threadId: string, shareId: string, orgSharedAt = NOW, organizationId = ORG, ownerId = OWNER) =>
    await run(async (ctx) => await ctx.db.insert("threadShares", { organizationId, orgPermission: "read", orgSharedAt, ownerId, shareId, threadId }));

const pageOf = async (result: Promise<any>): Promise<any[]> => {
    const { page } = await result;

    return page;
};

const pinRoutesOf = async (threadId: string): Promise<number> => {
    const routes = await run(async (ctx) => await pageOf(ctx.db.sharedPinRoutes.findMany({ where: { threadId } })));

    return routes.length;
};

const sharesOf = async (threadId: string) => await run(async (ctx) => await pageOf(ctx.db.threadShares.findMany({ where: { threadId } })));
const countShares = async (organizationId: string): Promise<number> => {
    const rows = await run(async (ctx) => await pageOf(ctx.db.threadShares.findMany({ where: { organizationId } })));

    return rows.length;
};
const rowCountOf = async (threadId: string): Promise<number> => {
    const rows = await sharesOf(threadId);

    return rows.length;
};
const cardsOf = async (threadId: string) => await run(async (ctx) => await pageOf(ctx.db.threadShareCards.findMany({ where: { threadId } })));
const cardOf = async (threadId: string) => {
    const [card] = await cardsOf(threadId);

    return card;
};
const cardCountOf = async (threadId: string): Promise<number> => {
    const cards = await cardsOf(threadId);

    return cards.length;
};
/** The card's own fields, without its id and creation time (which the harness sets). */
const cardFieldsOf = async (threadId: string) => {
    const card = await cardOf(threadId);

    return card === undefined
        ? undefined
        : { lastActivityAt: card.lastActivityAt, ownerId: card.ownerId, threadId: card.threadId, title: card.title, updatedAt: card.updatedAt };
};
/** Runs `first`, then every continuation job it (and they) scheduled, as the scheduler would. */
const drain = async (first: () => Promise<unknown>, continuations: Record<string, unknown>) => {
    const seen = harness.scheduler.list().length;

    await first();

    for (let index = seen; index < harness.scheduler.list().length; index += 1) {
        const job = harness.scheduler.list()[index]!;
        const next = continuations[String(job.functionPath)];

        if (next !== undefined) {
            await run(async (ctx) => await ctx.runMutation(next as never, job.args as never));
        }
    }
};
const sweepAll = async () =>
    await drain(async () => await run(async (ctx) => await ctx.runMutation(sweepShareCards, {})), {
        "agent_share_card_jobs:sweepShareCardsContinue": sweepShareCardsContinue,
    });
const cardProp = async (threadId: string, key: string) => {
    const card = await cardOf(threadId);

    return card?.[key];
};
const gateOf = async (threadId: string) => {
    const thread = await threadOf(threadId);

    return thread?.shareCard;
};
const syncCard = async (threadId: string) => await run(async (ctx) => await ctx.runMutation(syncShareCard, { threadId } as never));
/** The internal invite write (`agent/sharing.ts#createThreadInvite`, which the procedure calls after its own checks). */
const invite = async (threadId: string, invitedEmail = "invitee@example.com") =>
    await run(
        async (ctx) =>
            await ctx.runMutation(createInvite, {
                expiresAt: NOW + AGED * 10,
                invitedBy: OWNER,
                invitedEmail,
                inviteToken: `token-${invitedEmail}`,
                ownerId: OWNER,
                permission: "read",
                threadId,
            } as never),
    );
const threadOf = async (threadId: string) => await run(async (ctx) => await ctx.db.get("threads", threadId));
const fieldOf = async (threadId: string) => {
    const thread = await threadOf(threadId);

    return thread?.orgSharedWith;
};
const markerOf = async (threadId: string) => {
    const thread = await threadOf(threadId);

    return thread?.orgShareId;
};

beforeEach(async () => {
    // The harness gives a trigger no scheduler: the share card trigger's failed schedule is logged, and not what these tests are about.
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    process.env.STORAGE_SIGNING_SECRET = "test-storage-signing-secret";
    harness = lunoraTest(schema as never);
    ORG = (await run(async (ctx) => await ctx.db.insert("organization", { createdAt: 0, name: "Org", slug: "org" }))) as string;
    await addMember(OWNER);
    await addMember(MEMBER);
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    harness.close();
});

describe("setThreadOrgShare", () => {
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

    it("refuses anyone but the owner", async () => {
        const threadId = await newThread();

        await expect(share(threadId, true, MEMBER)).rejects.toMatchObject({ code: "NOT_FOUND" });
        expect(await sharesOf(threadId)).toHaveLength(0);
    });

    it("writes the field and one row carrying the same marker, in one mutation", async () => {
        const threadId = await newThread();

        await share(threadId);

        const [row] = await sharesOf(threadId);

        expect(await fieldOf(threadId)).toBe(ORG);
        expect(row).toMatchObject({ organizationId: ORG, orgPermission: "read", ownerId: OWNER, shareId: await markerOf(threadId) });
    });

    it("shares again as a NEW row under a new marker, leaving the earlier row to the sweep: it matches no marker and grants nothing", async () => {
        const threadId = await newThread();

        await share(threadId);

        const [first] = await sharesOf(threadId);

        await share(threadId);

        const rows = await sharesOf(threadId);
        const marker = await markerOf(threadId);
        const current = rows.filter((row: any) => row.shareId === marker);

        expect(rows).toHaveLength(2);
        expect(current).toHaveLength(1);
        expect(current[0]._id).not.toBe(first._id);
        expect(first.shareId).not.toBe(marker);
    });

    it("refuses to lock a chat while it is shared, and unsharing allows it", async () => {
        const threadId = await newThread();

        await share(threadId);
        await expect(as(OWNER).mutation(enableThreadLock as never, { passcode: "passcode-1", threadId } as never)).rejects.toMatchObject({
            message: expect.stringContaining("Remove shared access"),
        });

        await share(threadId, false);
        await as(OWNER).mutation(enableThreadLock as never, { passcode: "passcode-1", threadId } as never);
        const locked = await threadOf(threadId);

        expect(locked.lockedAt).toEqual(expect.any(Number));
    });

    it("unshares by deleting every row the chat has, then the field, whatever state it finds", async () => {
        const threadId = await newThread();

        await share(threadId);
        await insertRow(threadId, markerAged("orphan", AGED), NOW - AGED);
        await share(threadId, false);

        expect(await sharesOf(threadId)).toHaveLength(0);
        expect(await fieldOf(threadId)).toBeUndefined();
    });

    it("keeps device tools out of a chat whose field is set, with no row: the field alone decides", async () => {
        const threadId = await newThread();
        const fieldOnly = await newThread({ orgSharedWith: ORG });
        const thread = await threadOf(threadId);

        // The control: a chat that was never shared is eligible.
        expect(isDeviceEligibleThread(thread, OWNER, false)).toBe(true);
        await expect(run(async (ctx) => await loadEligibleThread(ctx, threadId as never, OWNER))).resolves.not.toBeNull();

        expect(await sharesOf(fieldOnly)).toHaveLength(0);
        await expect(run(async (ctx) => await loadEligibleThread(ctx, fieldOnly as never, OWNER))).resolves.toBeNull();
    });

    it("counts a chat with only the field as shared with others, for the private-chat checks", async () => {
        const threadId = await newThread({ orgSharedWith: ORG });
        const thread = await threadOf(threadId);

        await expect(run(async (ctx) => await pastChatsRefusal(ctx, thread, OWNER, NOW))).resolves.toBe("not_private");
    });
});

describe("a re-share whose shard commit fails after its D1 write", () => {
    it("leaves the earlier share working: its marker still in the field and its row still there, beside an orphan row that grants nothing", async () => {
        const threadId = await newThread();

        await share(threadId);

        const marker = await markerOf(threadId);
        const [kept] = await sharesOf(threadId);

        // The shard rolls the field back on the failed commit; the D1 row it inserted persists. Modelled by the same two effects: the
        // failing transaction (which rolls back everything in this harness) and the persisted insert applied after it.
        await expect(
            run(async (ctx) => {
                await writeOrgShare(ctx, threadId as never, ORG);

                throw new Error("the commit failed");
            }),
        ).rejects.toThrow("the commit failed");
        await insertRow(threadId, markerAged("persisted", 1000), NOW);

        expect(await markerOf(threadId)).toBe(marker);
        const both = await sharesOf(threadId);
        const orphan = both.find((row: any) => row._id !== kept._id);

        expect(both.map((row: any) => row._id)).toContain(kept._id);
        expect(both).toHaveLength(2);

        // Old enough, the orphan goes, and the earlier share's own row stays.
        await run(async (ctx) => {
            await ctx.db.patch("threadShares", orphan._id, { orgSharedAt: NOW - AGED });
        });
        await run(async (ctx) => await ctx.runMutation(sweepOrgShareRows, {}));

        const left = await sharesOf(threadId);

        expect(left).toHaveLength(1);
        expect(left[0].shareId).toBe(marker);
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
    });

    it("leaves nothing when the transaction fails after the write: the field rolls back, and so does the row in this harness", async () => {
        const threadId = await newThread();

        await expect(
            run(async (ctx) => {
                await writeOrgShare(ctx, threadId as never, ORG);

                throw new Error("the commit failed");
            }),
        ).rejects.toThrow("the commit failed");

        expect(await fieldOf(threadId)).toBeUndefined();
    });
});

describe("an invite written over a chat that is being deleted", () => {
    it("is refused once the delete has marked the chat", async () => {
        const threadId = await newThread();

        await run(async (ctx) => await ctx.db.patch("threads", threadId, { deletingAt: NOW }));
        await expect(invite(threadId)).rejects.toMatchObject({ code: "NOT_FOUND", message: "This chat was deleted." });
    });
});

describe("what ends a share", () => {
    it("is ended by moving the chat to the trash", async () => {
        const threadId = await newThread();

        await share(threadId);
        await run(async (ctx) => await ctx.runMutation(softDeleteThread, { threadId }));

        expect(await sharesOf(threadId)).toHaveLength(0);
        expect(await fieldOf(threadId)).toBeUndefined();
    });

    it("is ended by deleting the chat for good, on the first page of the purge and again on the last", async () => {
        const threadId = await newThread();
        const other = await newThread();

        await run(async (ctx) => {
            for (let order = 0; order < 3; order += 1) {
                await ctx.db.insert("messages", { order, status: "success", stepOrder: 0, text: "m", threadId, tool: false, userId: OWNER });
            }
        });
        await share(threadId);
        await share(other);

        const first = await run(async (ctx) => await ctx.runMutation(deletePageForThreadId, { limit: 1, threadId }));

        expect(first.isDone).toBe(false);
        expect(await sharesOf(threadId)).toHaveLength(0);
        expect(await fieldOf(threadId)).toBeUndefined();

        await run(async (ctx) => await ctx.runMutation(deleteAllForThreadIdAsync, { threadId: other }));
        expect(await sharesOf(other)).toHaveLength(0);
    });

    it("is ended by filing the chat under another organization, and kept when the organization is the same", async () => {
        const threadId = await newThread();
        const refile = async (organizationId: string) =>
            await run(async (ctx) => await ctx.runMutation(updateThread, { patch: { organizationId }, threadId } as never));

        await share(threadId);
        await refile(ORG);
        expect(await sharesOf(threadId)).toHaveLength(1);

        await refile("org-2");
        expect(await sharesOf(threadId)).toHaveLength(0);
        expect(await fieldOf(threadId)).toBeUndefined();
    });

    it("is ended by the chat becoming stateless, or temporary through either path", async () => {
        const stateless = await newThread();
        const viaInsert = await newThread();
        const viaPatch = await newThread();

        for (const threadId of [stateless, viaInsert, viaPatch]) {
            await share(threadId);
        }

        await run(async (ctx) => await ctx.runMutation(updateThreadSettings, { patch: { statelessMode: true } as never, threadId: stateless }));
        await run(async (ctx) => await insertTemporaryThread(ctx, { expiresAt: NOW + 3_600_000, threadId: viaInsert as never }));
        await run(async (ctx) => await ctx.runMutation(updateThread, { patch: { isTemporary: true }, threadId: viaPatch } as never));

        for (const threadId of [stateless, viaInsert, viaPatch]) {
            expect(await sharesOf(threadId)).toHaveLength(0);
            expect(await fieldOf(threadId)).toBeUndefined();
        }
    });

    it("holds the state table at every step: the field and its row are written together, and end together", async () => {
        const threadId = await newThread();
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
        await share(threadId);
        // The earlier share's row lingers beside the current one until the sweep: two rows, one marker matching.
        await expectState(2, ORG);
        await run(async (ctx) => await ctx.runMutation(updateThread, { patch: { organizationId: "org-2" }, threadId } as never));
        await expectState(0, undefined);
    });

    it("costs a chat that was never shared no read of the share table, on being made temporary or trashed", async () => {
        const temporary = await newThread();
        const trashed = await newThread();
        const made = await measureDb(
            async () => await run(async (ctx) => await insertTemporaryThread(ctx, { expiresAt: NOW + 3_600_000, threadId: temporary as never })),
        );
        const gone = await measureDb(async () => await run(async (ctx) => await ctx.runMutation(softDeleteThread, { threadId: trashed })));

        expect(made.cost.byTable["threadShares"] ?? 0).toBe(0);
        expect(gone.cost.byTable["threadShares"] ?? 0).toBe(0);
        // The card's gate is the thread's own field: a chat that never had one costs no read of the card table either.
        expect(made.cost.byTable["threadShareCards"] ?? 0).toBe(0);
        expect(gone.cost.byTable["threadShareCards"] ?? 0).toBe(0);
    });
});

describe("hard-deleting a chat that is shared and pinned", () => {
    it("ends the share on the first page and drains its pin routes over several pages, each within the invocation's budget", async () => {
        const threadId = await newThread();

        await share(threadId);

        // Ten share rows in all (the current one and nine of earlier shares) and the chat's card; and fifteen collaborator pin routes.
        for (let index = 0; index < 9; index += 1) {
            await insertRow(threadId, markerAged(`earlier-${String(index)}`, 1000), NOW);
        }

        await run(async (ctx) => {
            for (let index = 0; index < 15; index += 1) {
                await ctx.db.insert("sharedPinRoutes", { createdAt: index, ownerId: OWNER, threadId, userId: `collaborator-${String(index)}` });
            }
        });

        const routesLeft = async () => await pinRoutesOf(threadId);
        const sharedRowsLeft = async () => (await rowCountOf(threadId)) + (await cardCountOf(threadId));
        const planned: number[] = [];
        let args: Record<string, unknown> = { threadId };
        let calls = 0;

        for (; calls < 8; calls += 1) {
            const routesBefore = await routesLeft();
            const sharesBefore = await sharedRowsLeft();
            const before = harness.scheduler.list().length;
            const { cost } = await measureDb(async () => await run(async (ctx) => await ctx.runMutation(deleteAllForThreadIdAsync, args as never)));
            const deleted = routesBefore - (await routesLeft()) + (sharesBefore - (await sharedRowsLeft()));

            // A delete is two statements as the repo counts them: the measured statements plus one more per global row deleted.
            planned.push(cost.global + deleted);

            if (calls === 0) {
                expect(await sharesOf(threadId)).toHaveLength(0);
                expect(await cardsOf(threadId)).toHaveLength(0);
                expect(await fieldOf(threadId)).toBeUndefined();
            }

            const next = harness.scheduler
                .list()
                .slice(before)
                .find((job: any) => job.functionPath === "agent_threads:deleteAllForThreadIdAsync");

            if (next === undefined) {
                break;
            }

            // The job carries nulls for what is not set; the mutation takes those absent.
            args = Object.fromEntries(Object.entries(next.args as Record<string, unknown>).filter(([, value]) => value !== null && value !== undefined));
        }

        expect(calls).toBeGreaterThan(0);
        expect(Math.max(...planned)).toBeLessThanOrEqual(50);
        expect(await routesLeft()).toBe(0);
        expect(await threadOf(threadId)).toBeNull();
    });
});

describe("deleting an account that owns a heavily re-shared and pinned chat", () => {
    it("ends the share before the pin routes drain, and keeps every call within the invocation's 50 global statements", async () => {
        const threadId = await newThread();

        await share(threadId);

        // Five share rows in all (the current one and four of earlier shares) and the chat's card, and nineteen collaborator pin routes.
        for (let index = 0; index < 4; index += 1) {
            await insertRow(threadId, markerAged(`earlier-${String(index)}`, 1000), NOW);
        }

        await run(async (ctx) => {
            for (let index = 0; index < 19; index += 1) {
                await ctx.db.insert("sharedPinRoutes", { createdAt: index, ownerId: OWNER, threadId, userId: `collaborator-${String(index)}` });
            }
        });

        const countRoutes = async () => await pinRoutesOf(threadId);
        const countRows = async () => (await rowCountOf(threadId)) + (await cardCountOf(threadId));
        const planned: number[] = [];
        let state: Record<string, unknown> = { messagesCursor: null, threadInProgress: null, threadsCursor: null, userId: OWNER };
        let calls = 0;

        for (; calls < 10; calls += 1) {
            const before = (await countRoutes()) + (await countRows());
            const { cost, result } = await measureDb(async () => await run(async (ctx) => await ctx.runMutation(deletePageForUserId, state as never)));
            const deleted = before - (await countRoutes()) - (await countRows());

            // A delete is two statements as the repo counts them: the measured statements plus one more per global row deleted.
            planned.push(cost.global + deleted);

            // The share is ended by the first call that reaches the chat's pins: no route is drained while a share row is left.
            if ((await countRoutes()) < 19) {
                expect(await countRows()).toBe(0);
            }

            if ((result as { threadInProgress: unknown }).threadInProgress === null && (await threadOf(threadId)) === null) {
                break;
            }

            // Nulls stay: `messagesCursor`, `threadInProgress` and `threadsCursor` are required; the optional ones are dropped when unset.
            const { deltaCursor, messagesCursor, streamOrder, streamsInProgress, threadInProgress, threadsCursor } = result as Record<string, unknown>;

            state = {
                ...(deltaCursor !== undefined && { deltaCursor }),
                messagesCursor: messagesCursor ?? null,
                ...(streamOrder !== undefined && { streamOrder }),
                ...(streamsInProgress !== undefined && { streamsInProgress }),
                threadInProgress: threadInProgress ?? null,
                // The harness answers a last page with no continue cursor, which the chain reads as "pick a thread again": a placeholder
                // keeps it on the thread in progress, as the production cursor does.
                threadsCursor: threadsCursor ?? "last-page",
                userId: OWNER,
            };
        }

        expect(Math.max(...planned)).toBeLessThanOrEqual(50);
        expect(await countRoutes()).toBe(0);
        expect(await countRows()).toBe(0);
        expect(await threadOf(threadId)).toBeNull();
    });
});

describe("a purge that finishes in its first call", () => {
    it("plans the share's revoke once, so the whole call stays within 50 global statements", async () => {
        const threadId = await newThread();

        await share(threadId);

        // A share row beyond what one revoke reads, and a few pin routes: no messages or streams, so the first call is also the last.
        for (let index = 0; index < 11; index += 1) {
            await insertRow(threadId, markerAged(`earlier-${String(index)}`, 1000), NOW);
        }

        await run(async (ctx) => {
            for (let index = 0; index < 3; index += 1) {
                await ctx.db.insert("sharedPinRoutes", { createdAt: index, ownerId: OWNER, threadId, userId: `collaborator-${String(index)}` });
            }
        });

        const before = await sharesOf(threadId);
        const rowsBefore = before.length + (await cardCountOf(threadId));
        const { cost, result } = await measureDb(async () => await run(async (ctx) => await ctx.runMutation(deleteAllForThreadIdAsync, { threadId })));
        const after = await sharesOf(threadId);
        const rowsAfter = after.length + (await cardCountOf(threadId));

        expect(await cardsOf(threadId)).toHaveLength(0);
        expect(result).toEqual({ isDone: true });
        expect(await threadOf(threadId)).toBeNull();
        // A delete counts two statements: the measured ones, plus one more per global row it removed (the rest wait for the row sweep).
        expect(cost.global + (rowsBefore - rowsAfter) + 3).toBeLessThanOrEqual(50);
    });
});

describe("the organization jobs", () => {
    it("erasing an organization deletes its rows; the fields stay, grant nothing, and the field sweep clears them once old", async () => {
        const threadId = await newThread();

        await share(threadId);
        await run(async (ctx) => await ctx.runMutation(eraseOrganizationShares, { organizationId: ORG }));
        expect(await sharesOf(threadId)).toHaveLength(0);
        expect(await fieldOf(threadId)).toBe(ORG);

        await run(async (ctx) => await ctx.db.patch("threads", threadId, { orgShareId: markerAged("erased", AGED) }));
        await run(async (ctx) => await ctx.runMutation(sweepOrgSharedFields, {}));
        expect(await fieldOf(threadId)).toBeUndefined();
    });

    it("pruning deletes the rows of owners who left and keeps those of owners who are members", async () => {
        const gone = await newThread();
        const kept = await newThread({ userId: MEMBER });

        await share(gone);
        await share(kept, true, MEMBER);
        await dropMember(OWNER);
        await run(async (ctx) => await ctx.runMutation(pruneOrganizationShares, { organizationId: ORG }));

        expect(await sharesOf(gone)).toHaveLength(0);
        expect(await sharesOf(kept)).toHaveLength(1);
    });

    it("pruning that read an old row deletes only that row, and leaves the row of a re-share made before its delete", async () => {
        const threadId = await newThread();

        await share(threadId);
        await dropMember(OWNER);

        // The prune has read the old row (its owner is gone); then the owner rejoins and shares again: a NEW row beside the old one.
        await run(async (ctx) => {
            const stale = await ctx.db.threadShares.findMany({ consistency: "primary", limit: PRUNE_PAGE, where: { organizationId: ORG } });

            await ctx.db.insert("member", { createdAt: 0, organizationId: ORG, role: "member", userId: OWNER });
            await writeOrgShare(ctx, threadId as never, ORG);

            // The prune's delete of each row it read, by id.
            for (const row of stale.page) {
                await ctx.db.delete("threadShares", row._id);
            }
        });

        const rows = await sharesOf(threadId);

        expect(rows).toHaveLength(1);
        expect(rows[0].shareId).toBe(await markerOf(threadId));
    });

    it("keeps the shares of owners a full member page did not return (duplicate member rows), and deletes those of owners it proves gone", async () => {
        const a = await newThread();
        const b = await newThread({ userId: MEMBER });
        const gone = "org-gone-owner";
        const c = await newThread({ userId: gone });

        await share(a);
        await share(b, true, MEMBER);
        await insertRow(c, markerAged("c", 1000), NOW, ORG, gone);

        // Owner `org-owner` has four member rows: with three owners the page limit is six, so it is not full and `gone` is proved absent.
        for (let index = 0; index < 3; index += 1) {
            await addMember(OWNER);
        }

        await run(async (ctx) => await ctx.runMutation(pruneOrganizationShares, { organizationId: ORG }));
        expect(await sharesOf(c)).toHaveLength(0);
        expect(await sharesOf(a)).toHaveLength(1);
        expect(await sharesOf(b)).toHaveLength(1);

        // Now enough duplicates to fill the page: an owner it did not return is kept, though nothing proves it is a member.
        const d = await newThread({ userId: "org-unseen-owner" });

        await insertRow(d, markerAged("d", 1000), NOW, ORG, "org-unseen-owner");

        for (let index = 0; index < 8; index += 1) {
            await addMember(OWNER);
        }

        await run(async (ctx) => await ctx.runMutation(pruneOrganizationShares, { organizationId: ORG }));
        expect(await sharesOf(d)).toHaveLength(1);
    });

    it("the daily sweep deletes rows whose owner left or whose organization is gone, and keeps the rest", async () => {
        const live = (await run(async (ctx) => await ctx.db.insert("organization", { createdAt: 0, name: "Live", slug: "live" }))) as string;
        const left = await newThread({ organizationId: live });
        const kept = await newThread({ organizationId: live, userId: MEMBER });
        const gone = await newThread({ organizationId: "org-gone" });

        await addMember(OWNER, live);
        await addMember(MEMBER, live);
        await addMember(OWNER, "org-gone");
        await share(left);
        await share(kept, true, MEMBER);
        // The organization is gone, so sharing would refuse it: the row is written below the procedure, as it was when it existed.
        await run(async (ctx) => await ctx.db.patch("threads", gone, { orgSharedWith: "org-gone", orgShareId: "gone-share" }));
        await insertRow(gone, "gone-share", NOW, "org-gone");
        await dropMember(OWNER, live);

        await run(async (ctx) => await ctx.runMutation(sweepOrphanedOrganizationShares, {}));

        expect(await sharesOf(left)).toHaveLength(0);
        expect(await sharesOf(gone)).toHaveLength(0);
        expect(await sharesOf(kept)).toHaveLength(1);
    });

    it("the daily sweep keeps an organization's shares when its member lookup fails, deletes the others and schedules the next page", async () => {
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
                    shareId: `s-${String(index)}`,
                    threadId,
                });
                made.push(threadId);
            }

            return made;
        });
        // The order the sweep will read the page in, taken the same way it takes it.
        const firstPage = await run(async (ctx) => await ctx.db.threadShares.findMany({ consistency: "primary", limit: SWEEP_PAGE, where: {} }));
        const pageOrder = firstPage.page.map((row: any) => row._id);
        const everyRow = await run(async (ctx) => await ctx.db.threadShares.findMany({ consistency: "primary", where: {} }));
        const beyondPage = everyRow.page.map((row: any) => row._id).filter((id: string) => !pageOrder.includes(id));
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
        // The page is the first SWEEP_PAGE rows in the order the sweep read them, and its second organization is the one whose member
        // lookup failed: that row and the rows past the page survive; every other row of the page is deleted.
        const survivorsOf = perThread.flatMap((rows) => rows.map((row: any) => row._id));

        expect(survivorsOf.toSorted((left: string, right: string) => left.localeCompare(right))).toEqual(
            [pageOrder[1], ...beyondPage].toSorted((left: string, right: string) => left.localeCompare(right)),
        );
        expect(harness.scheduler.list().filter((job: any) => job.functionPath === "agent_org_share_jobs:sweepOrphanedOrganizationShares")).toHaveLength(1);
    });
});

describe("the sweeps on the owner's shard only end things, and only what is old", () => {
    it("never shares again a chat whose owner revoked it when the field clear failed: an old field with no row is cleared", async () => {
        const revoked = await newThread();
        const live = await newThread();

        await share(revoked);
        await share(live);
        // The revoke deleted the row, and its field clear failed: the field is left, old, with no row; the owner is still a member.
        const [revokedRow] = await sharesOf(revoked);

        await run(async (ctx) => await ctx.db.delete("threadShares", revokedRow._id));
        await run(async (ctx) => await ctx.db.patch("threads", revoked, { orgShareId: markerAged("revoked", AGED) }));

        await run(async (ctx) => await ctx.runMutation(sweepOrgSharedFields, {}));

        expect(await fieldOf(revoked)).toBeUndefined();
        expect(await sharesOf(revoked)).toHaveLength(0);
        expect(await fieldOf(live)).toBe(ORG);
    });

    it("leaves a field with no row alone while its marker is young", async () => {
        const threadId = await newThread({ orgSharedWith: ORG, orgShareId: markerAged("young", 1000) });

        await run(async (ctx) => await ctx.runMutation(sweepOrgSharedFields, {}));

        expect(await fieldOf(threadId)).toBe(ORG);
    });

    it("clears a field whose row carries another marker once the field is old, and never writes a row", async () => {
        const threadId = await newThread({ orgSharedWith: ORG, orgShareId: markerAged("field", AGED) });

        await insertRow(threadId, "another-share", NOW);
        await run(async (ctx) => await ctx.runMutation(sweepOrgSharedFields, {}));

        expect(await fieldOf(threadId)).toBeUndefined();
        expect(await sharesOf(threadId)).toHaveLength(1);
    });

    it("deletes an old row whose marker is not its thread's, and keeps a young one", async () => {
        const old = await newThread({ orgSharedWith: ORG, orgShareId: "current" });
        const young = await newThread({ orgSharedWith: ORG, orgShareId: "current" });

        await insertRow(old, "stale-old", NOW - AGED);
        await insertRow(young, "stale-young", NOW);
        await run(async (ctx) => await ctx.runMutation(sweepOrgShareRows, {}));

        expect(await sharesOf(old)).toHaveLength(0);
        expect(await sharesOf(young)).toHaveLength(1);
    });

    it("deletes an old orphan row from a failed shard commit (its field never came), and keeps a young one written before its field", async () => {
        const failed = await newThread();
        const inFlight = await newThread();

        await insertRow(failed, markerAged("lost", AGED), NOW - AGED);
        await insertRow(inFlight, markerAged("coming", 1000), NOW);
        await run(async (ctx) => await ctx.runMutation(sweepOrgShareRows, {}));

        expect(await sharesOf(failed)).toHaveLength(0);
        expect(await sharesOf(inFlight)).toHaveLength(1);
    });

    it("keeps the row of a current share, old or not, and deletes an old row whose thread is gone", async () => {
        const current = await newThread();
        const gone = await newThread();

        await share(current);
        const [currentRow] = await sharesOf(current);

        await run(async (ctx) => await ctx.db.patch("threadShares", currentRow._id, { orgSharedAt: 0 }));
        await insertRow(gone, "of-a-deleted-chat", NOW - AGED);
        await run(async (ctx) => await ctx.db.delete("threads", gone));
        await run(async (ctx) => await ctx.runMutation(sweepOrgShareRows, {}));

        expect(await sharesOf(current)).toHaveLength(1);
        expect(await sharesOf(gone)).toHaveLength(0);
    });
});

describe("the owner's sweeps while an account merge runs", () => {
    it.each(["merging", "importing"] as const)("leave the shard's rows and fields alone while a %s marker is live, and act once it is gone", async (kind) => {
        // A merge copies threads to the target and clears them from the source before it re-points the rows' owner: for that while a
        // row has no thread yet, or a field no row, and a sweep would end a share that is only moving.
        const noThread = await newThread();
        const noRow = await newThread({ orgSharedWith: ORG, orgShareId: markerAged("moving", AGED) });

        await insertRow(noThread, markerAged("mid-merge", AGED), NOW - AGED);
        await run(async (ctx) => await ctx.db.delete("threads", noThread));

        const marker = await run(async (ctx) => await ctx.db.insert("accountMoves", { createdAt: NOW, kind, userId: OWNER }));

        await run(async (ctx) => await ctx.runMutation(sweepOrgShareRows, {}));
        await run(async (ctx) => await ctx.runMutation(sweepOrgSharedFields, {}));

        expect(await sharesOf(noThread)).toHaveLength(1);
        expect(await fieldOf(noRow)).toBe(ORG);

        // The merge finishes (its marker goes); the rows are the target's now, matching or not, and the sweeps judge them again.
        await run(async (ctx) => await ctx.db.delete("accountMoves", marker));
        await run(async (ctx) => await ctx.runMutation(sweepOrgShareRows, {}));
        await run(async (ctx) => await ctx.runMutation(sweepOrgSharedFields, {}));

        expect(await sharesOf(noThread)).toHaveLength(0);
        expect(await fieldOf(noRow)).toBeUndefined();
    });
});

describe("erasing an account", () => {
    it("deletes the share rows of the owner's chats", async () => {
        const threadId = await newThread();

        await share(threadId);
        await run(async (ctx) => await eraseGrantRevisionsForUser(ctx, OWNER));

        expect(await sharesOf(threadId)).toHaveLength(0);
    });

    it("schedules the member prune in the deleting transaction, once per organization", async () => {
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

    it("exports only the shares that hold: a re-share's earlier row, waiting for the sweep, is read and counted but not exported", async () => {
        const threadId = await newThread();
        const orphaned = await newThread();

        await share(threadId);
        // The clock moves on between the two shares, so their rows are told apart by time too.
        vi.setSystemTime(NOW + 60_000);
        await share(threadId);
        await insertRow(orphaned, markerAged("orphan", 1000));

        const marker = await markerOf(threadId);
        const rows = await sharesOf(threadId);
        const currentRow = rows.find((row: any) => row.shareId === marker);
        const exported = await run(async (ctx) => await ctx.runQuery(collectOrgSharesForExport, { userId: OWNER }));

        expect(rows).toHaveLength(2);
        expect(currentRow.orgSharedAt).toBe(NOW + 60_000);
        expect(exported.shares).toEqual([{ organizationId: ORG, orgPermission: "read", orgSharedAt: currentRow.orgSharedAt, threadId }]);
        // Exactly what the query read, measured as it measures it: the three share rows of the owner, and each row's thread document
        // (the re-shared chat's twice, the orphan's once), kept or not.
        const read = await run(async (ctx) => {
            const owned = await pageOf(ctx.db.threadShares.findMany({ consistency: "primary", where: { ownerId: OWNER } }));
            const threads = await Promise.all(owned.map(async (row: any) => await ctx.db.get("threads", row.threadId)));

            return { owned, threads };
        });
        const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

        expect(read.owned).toHaveLength(3);
        expect(exported.readBytes).toBe([...read.owned, ...read.threads].reduce((total: number, value: unknown) => total + bytes(value), 0));
    });

    it("stops a call at the thread byte cap and resumes after the last share it handled, losing none", async () => {
        // Three chats whose documents are large (a summary has no size limit): two of them pass the cap, so the first call ends after the
        // second and the third is reached by the cursor it returns.
        const big = "x".repeat(Math.ceil(ORG_SHARES_READ_BYTES / 2) + 1000);
        const threads: string[] = [];

        for (let index = 0; index < 3; index += 1) {
            const threadId = await newThread({ summary: big });

            await share(threadId);
            threads.push(threadId);
        }

        const first = await run(async (ctx) => await ctx.runQuery(collectOrgSharesForExport, { userId: OWNER }));

        expect(first.shares).toHaveLength(2);
        expect(first.continueCursor).toEqual(expect.any(String));

        const second = await run(async (ctx) => await ctx.runQuery(collectOrgSharesForExport, { cursor: first.continueCursor, userId: OWNER }));

        expect(second.shares).toHaveLength(1);
        expect(second.continueCursor).toBeUndefined();

        // Told how little of the section's budget is left, a call still handles one share, so a single huge thread makes progress.
        const squeezed = await run(async (ctx) => await ctx.runQuery(collectOrgSharesForExport, { maxBytes: 1, userId: OWNER }));

        expect(squeezed.shares).toHaveLength(1);
        expect(squeezed.continueCursor).toEqual(expect.any(String));
        expect(
            [...first.shares, ...second.shares].map((share_) => share_.threadId).toSorted((left: string, right: string) => left.localeCompare(right)),
        ).toEqual(threads.toSorted((left: string, right: string) => left.localeCompare(right)));
    });

    it("exports the owner's share records as stored", async () => {
        const threadId = await newThread();

        await share(threadId);

        const [stored] = await sharesOf(threadId);
        const exported = await run(async (ctx) => await ctx.runQuery(collectOrgSharesForExport, { userId: OWNER }));

        expect(exported.shares).toEqual([{ organizationId: ORG, orgPermission: "read", orgSharedAt: stored.orgSharedAt, threadId }]);
        expect(exported.continueCursor).toBeUndefined();
    });
});

describe("a full page of a share job stays within a Worker invocation's 50 D1 statements", () => {
    const BUDGET = 25;
    /** The repo counts a delete as two statements (`WRITE_STATEMENTS`): the measured statements plus one more per row deleted. */
    const planned = (statements: number, deleted: number) => statements + deleted;

    const seed = async (count: number, organizationId: string, shareFor: (index: number) => { orgSharedAt: number; shareId: string }) =>
        await run(async (ctx) => {
            for (let index = 0; index < count; index += 1) {
                const ownerId = `page-owner-${organizationId}-${String(index)}`;
                const threadId = await insertThread(ctx.db, { createdBy: ownerId, organizationId, status: "active", title: "T", userId: ownerId });

                await ctx.db.insert("threadShares", { organizationId, orgPermission: "read", ownerId, threadId, ...shareFor(index) });
            }
        });

    it("holds for the daily sweep, with an organization and an owner to look up per row", async () => {
        const orgs = await run(async (ctx) => {
            const made: string[] = [];

            for (let index = 0; index < SWEEP_PAGE; index += 1) {
                made.push((await ctx.db.insert("organization", { createdAt: 0, name: `O${String(index)}`, slug: `o-${String(index)}` })) as string);
            }

            return made;
        });

        for (const [index, organizationId] of orgs.entries()) {
            await seed(1, organizationId, () => {
                return { orgSharedAt: 0, shareId: `s-${String(index)}` };
            });
        }

        const { cost } = await measureDb(async () => await run(async (ctx) => await ctx.runMutation(sweepOrphanedOrganizationShares, {})));

        // Every row the page seeded is an orphan the sweep deletes.
        expect(planned(cost.global, SWEEP_PAGE)).toBeLessThanOrEqual(BUDGET);
    });

    it("holds for the member prune and an organization's erase, each on a full page of its own", async () => {
        await seed(PRUNE_PAGE, "org-prune", (index) => {
            return { orgSharedAt: 0, shareId: `p-${String(index)}` };
        });
        await seed(ERASE_PAGE, "org-erase", (index) => {
            return { orgSharedAt: 0, shareId: `e-${String(index)}` };
        });

        const prune = await measureDb(async () => await run(async (ctx) => await ctx.runMutation(pruneOrganizationShares, { organizationId: "org-prune" })));
        const erase = await measureDb(async () => await run(async (ctx) => await ctx.runMutation(eraseOrganizationShares, { organizationId: "org-erase" })));

        expect(planned(prune.cost.global, PRUNE_PAGE)).toBeLessThanOrEqual(BUDGET);
        expect(planned(erase.cost.global, ERASE_PAGE)).toBeLessThanOrEqual(BUDGET);
        expect(await countShares("org-prune")).toBe(0);
        expect(await countShares("org-erase")).toBe(0);
    });

    it("holds for the card sweep: a full page of old cards, each with a grant, share and invite lookup and a delete", async () => {
        vi.setSystemTime(NOW);

        for (let index = 0; index < CARD_PAGE; index += 1) {
            await newThread();
        }

        await run(async (ctx) => {
            const { page } = await ctx.db.threads.findMany({ where: { userId: OWNER } });

            for (const thread of page) {
                await ctx.db.patch("threads", thread._id, { orgSharedWith: ORG, orgShareId: "sweep-marker" });
                await ctx.db.insert("threadShareCards", { lastActivityAt: NOW, ownerId: OWNER, threadId: thread._id, updatedAt: NOW });
            }
        });
        vi.setSystemTime(NOW + AGED);

        const cards = await measureDb(async () => await run(async (ctx) => await ctx.runMutation(sweepShareCards, {})));

        expect(planned(cards.cost.global, CARD_PAGE)).toBeLessThanOrEqual(BUDGET);
        // The page read, and each of its cards deleted.
        expect(cards.cost.byTable["threadShareCards"]).toBe(1 + CARD_PAGE);
    });

    it("holds for the reconcile pass: a full page of chats whose cards it has to make again", async () => {
        for (let index = 0; index < RECONCILE_PAGE; index += 1) {
            const threadId = await newThread({ title: `R${String(index)}` });

            await share(threadId);

            const cardId = await cardProp(threadId, "_id");

            await run(async (ctx) => await ctx.db.delete("threadShareCards", cardId));
        }

        const { cost } = await measureDb(async () => await run(async (ctx) => await ctx.runMutation(reconcileShareCards, {})));

        expect(planned(cost.global, RECONCILE_PAGE)).toBeLessThanOrEqual(BUDGET);
        expect(cost.byTable["threadShareCards"]).toBe(RECONCILE_PAGE * 2);
    });

    /** Chats whose reference scan runs to its limit: 10 expired grants, a marker with no row, 10 expired invites, and an old card; `gated` ones are the reconcile pass's. */
    const seedWorst = async (count: number, gated: boolean) => {
        const threads: string[] = [];

        for (let index = 0; index < count; index += 1) {
            const threadId = await newThread({ orgSharedWith: ORG, orgShareId: markerAged(`worst-${String(index)}`, 1000) });

            threads.push(threadId);
            await run(async (ctx) => {
                if (gated) {
                    await ctx.db.patch("threads", threadId as never, { shareCard: 0 });
                }

                await ctx.db.insert("threadShareCards", { lastActivityAt: NOW, ownerId: OWNER, threadId: threadId as never, updatedAt: NOW - AGED });

                for (let held = 0; held < 10; held += 1) {
                    await ctx.db.insert("threadAccess", {
                        expiresAt: NOW - 1,
                        grantedAt: 0,
                        grantedBy: OWNER,
                        ownerId: OWNER,
                        permission: "read",
                        revision: 1,
                        threadId: threadId as never,
                        userId: `w${String(index)}-${String(held)}`,
                    });
                    await ctx.db.insert("threadInvites", {
                        expiresAt: NOW - 1,
                        invitedBy: OWNER,
                        invitedEmail: `w${String(index)}-${String(held)}@example.com`,
                        inviteToken: `w-${String(index)}-${String(held)}`,
                        ownerId: OWNER,
                        permission: "read",
                        status: "pending",
                        threadId: threadId as never,
                    });
                }
            });
        }

        return threads;
    };

    it("holds the card sweep's WORST page: every card's scan runs to its limit and ends in a delete, within 25", async () => {
        const threads = await seedWorst(CARD_PAGE, false);
        const { cost } = await measureDb(async () => await run(async (ctx) => await ctx.runMutation(sweepShareCards, {})));

        for (const threadId of threads) {
            expect(await cardCountOf(threadId)).toBe(0);
        }

        // 2 merge checks + 1 page read + CARD_PAGE * (4 reads + 2 for the delete), the delete counted as the repo counts it.
        expect(planned(cost.global, CARD_PAGE)).toBe(3 + CARD_PAGE * 6);
        expect(planned(cost.global, CARD_PAGE)).toBeLessThanOrEqual(BUDGET);
    });

    it("holds the reconcile pass's WORST page: every chat's scan runs to its limit and its old card goes, within 25", async () => {
        const threads = await seedWorst(RECONCILE_PAGE, true);
        const { cost } = await measureDb(async () => await run(async (ctx) => await ctx.runMutation(reconcileShareCards, {})));

        for (const threadId of threads) {
            expect(await cardCountOf(threadId)).toBe(0);
            expect(await gateOf(threadId)).toBeUndefined();
        }

        // 2 merge checks (the daily claim is the shard's own table) + RECONCILE_PAGE * (1 card read + 4 reads + 2 for the delete); the page of chats is the shard's own table.
        expect(planned(cost.global, RECONCILE_PAGE)).toBe(2 + RECONCILE_PAGE * 7);
        expect(planned(cost.global, RECONCILE_PAGE)).toBeLessThanOrEqual(BUDGET);
    });

    it("holds the discovery pass's WORST page: a full page of invites, each making a card, within 25", async () => {
        await run(async (ctx) => {
            for (let index = 0; index < DISCOVER_PAGE; index += 1) {
                const threadId = await insertThread(ctx.db, { createdBy: OWNER, organizationId: ORG, status: "active", title: "T", userId: OWNER });

                await ctx.db.insert("threadInvites", {
                    expiresAt: NOW + AGED,
                    invitedBy: OWNER,
                    invitedEmail: `d${String(index)}@example.com`,
                    inviteToken: `d-${String(index)}`,
                    ownerId: OWNER,
                    permission: "read",
                    status: "pending",
                    threadId,
                });
            }
        });

        // The first page is the grants' (none): run the invites' directly, as the continuation would.
        const { cost } = await measureDb(async () => await run(async (ctx) => await ctx.runMutation(discoverShareCardsContinue, { phase: "invites" })));

        // 2 merge checks + 1 page read + DISCOVER_PAGE * (1 card read + 1 insert, counted as two statements).
        expect(planned(cost.global, DISCOVER_PAGE)).toBe(3 + DISCOVER_PAGE * 3);
        expect(planned(cost.global, DISCOVER_PAGE)).toBeLessThanOrEqual(BUDGET);
    });

    it("holds for the owner's two sweeps: one statement for a page of fields, one page read and the deletes for rows", async () => {
        for (let index = 0; index < FIELD_PAGE; index += 1) {
            await newThread({ orgSharedWith: ORG, orgShareId: markerAged(`f${String(index)}`, AGED) });
        }

        const fields = await measureDb(async () => await run(async (ctx) => await ctx.runMutation(sweepOrgSharedFields, {})));

        expect(fields.cost.global).toBeLessThanOrEqual(4);

        await run(async (ctx) => {
            for (let index = 0; index < ROW_PAGE; index += 1) {
                const threadId = await insertThread(ctx.db, { createdBy: OWNER, organizationId: ORG, status: "active", title: "T", userId: OWNER });

                await ctx.db.insert("threadShares", {
                    organizationId: ORG,
                    orgPermission: "read",
                    orgSharedAt: 0,
                    ownerId: OWNER,
                    shareId: `r-${String(index)}`,
                    threadId,
                });
            }
        });

        const rows = await measureDb(async () => await run(async (ctx) => await ctx.runMutation(sweepOrgShareRows, {})));

        expect(planned(rows.cost.global, ROW_PAGE)).toBeLessThanOrEqual(BUDGET);
        expect(await countShares(ORG)).toBe(0);
    });
});

describe("the share card", () => {
    it("is made by an invite, and by an org share, once per chat, with the chat's title and activity", async () => {
        const invited = await newThread({ lastReplyAt: NOW - 5000, title: "Plan" });
        const shared = await newThread({ title: "Roadmap", updatedAt: NOW - 9000 });

        await invite(invited);
        await share(shared);

        expect(await cardFieldsOf(invited)).toEqual({ lastActivityAt: NOW - 5000, ownerId: OWNER, threadId: invited, title: "Plan", updatedAt: NOW });
        expect(await cardFieldsOf(shared)).toEqual({ lastActivityAt: NOW - 9000, ownerId: OWNER, threadId: shared, title: "Roadmap", updatedAt: NOW });
        expect(await gateOf(invited)).toBe(0);

        // A second way of sharing the same chat makes no second card.
        await share(invited);
        await invite(invited, "other@example.com");

        expect(await cardsOf(invited)).toHaveLength(1);
        expect(await cardsOf(shared)).toHaveLength(1);
    });

    it("follows a rename and a reply when the trigger's job runs, taking the thread as it is then", async () => {
        const threadId = await newThread({ lastReplyAt: NOW - 5000, title: "Before" });

        await share(threadId);
        await run(async (ctx) => await ctx.db.patch("threads", threadId, { title: "After" }));
        await syncCard(threadId);
        expect(await cardFieldsOf(threadId)).toEqual({ lastActivityAt: NOW - 5000, ownerId: OWNER, threadId, title: "After", updatedAt: NOW });

        // Two replies before the debounced job runs: it records the last one, and takes its due stamp off the thread.
        await run(async (ctx) => await ctx.db.patch("threads", threadId, { lastReplyAt: NOW + 1000, shareCard: NOW + 60_000 }));
        await run(async (ctx) => await ctx.db.patch("threads", threadId, { lastReplyAt: NOW + 2000 }));

        // An earlier job (a rename's) runs inside the window: it syncs, and leaves the window's stamp for its own job.
        await syncCard(threadId);
        expect(await gateOf(threadId)).toBe(NOW + 60_000);

        vi.setSystemTime(NOW + 60_000);
        await syncCard(threadId);

        // The job that came inside the window had recorded the last reply already: this one finds nothing to change and writes nothing.
        expect(await cardFieldsOf(threadId)).toEqual({ lastActivityAt: NOW + 2000, ownerId: OWNER, threadId, title: "After", updatedAt: NOW });
        expect(await gateOf(threadId)).toBe(0);
    });

    it("writes no change when nothing moved, and never brings back a card the sweep removed", async () => {
        const threadId = await newThread({ title: "Same" });

        await share(threadId);
        vi.setSystemTime(NOW + 1000);

        const { cost } = await measureDb(async () => await syncCard(threadId));

        expect(await cardProp(threadId, "updatedAt")).toBe(NOW);
        expect(cost.byTable["threadShareCards"]).toBe(1);

        const cardId = await cardProp(threadId, "_id");

        await run(async (ctx) => await ctx.db.delete("threadShareCards", cardId));
        await syncCard(threadId);

        expect(await cardsOf(threadId)).toHaveLength(0);
    });

    it.each([{ isTemporary: true }, { deleted: true }, { lockedAt: NOW }, { deletingAt: NOW }])(
        "never keeps a title for a chat that is %o: the trigger takes it off, and a later rename does not put it back",
        async (state) => {
            const threadId = await newThread({ title: "Secret" });

            await share(threadId);
            await run(async (ctx) => await ctx.db.patch("threads", threadId, state as never));
            await syncCard(threadId);

            expect(await cardProp(threadId, "title")).toBeUndefined();

            await run(async (ctx) => await ctx.db.patch("threads", threadId, { title: "Still secret" }));
            await syncCard(threadId);

            expect(await cardProp(threadId, "title")).toBeUndefined();
        },
    );

    it("is made without a title for a temporary chat that is invited", async () => {
        const threadId = await newThread({ isTemporary: true, title: "Scratch" });

        await invite(threadId);

        expect(await cardProp(threadId, "title")).toBeUndefined();
    });

    it("goes when every kind of sharing ends: the trash, and the delete for good", async () => {
        const trashed = await newThread();
        const purged = await newThread();

        await share(trashed);
        await invite(purged);
        await run(async (ctx) => await ctx.runMutation(softDeleteThread, { threadId: trashed }));
        await run(async (ctx) => await ctx.runMutation(deleteAllForThreadIdAsync, { threadId: purged }));

        expect(await cardsOf(trashed)).toHaveLength(0);
        expect(await gateOf(trashed)).toBeUndefined();
        expect(await cardsOf(purged)).toHaveLength(0);
    });

    it("keeps the chat's gate when its job finds no card: only the reconcile pass, which reads the references, may clear it", async () => {
        const threadId = await newThread();

        await share(threadId);

        const cardId = await cardProp(threadId, "_id");

        await run(async (ctx) => await ctx.db.delete("threadShareCards", cardId));
        await syncCard(threadId);

        expect(await gateOf(threadId)).toBe(0);
        expect(await cardsOf(threadId)).toHaveLength(0);
    });

    it("leaves no pending invite behind when the card cannot be made, and makes the card with the invite when it can", async () => {
        const failing = await newThread({ title: "Failing" });
        const working = await newThread({ title: "First" });
        const invitesOf = async (threadId: string) => await run(async (ctx) => await pageOf(ctx.db.threadInvites.findMany({ where: { threadId } })));

        // Inside the failing call, before anything is rolled back: no invite has been written yet when the card is asked for.
        let invitesWhenCardAsked = -1;

        vi.mocked(ensureShareCard).mockImplementationOnce(async (ctx) => {
            const { page } = await ctx.db.threadInvites.findMany({ where: { threadId: failing as never } });

            invitesWhenCardAsked = page.length;

            throw new Error("the card write failed");
        });
        await expect(invite(failing)).rejects.toThrow("the card write failed");
        expect(invitesWhenCardAsked).toBe(0);
        expect(await invitesOf(failing)).toHaveLength(0);
        expect(await gateOf(failing)).toBeUndefined();

        await invite(working);

        expect(await invitesOf(working)).toHaveLength(1);
        expect(await cardProp(working, "title")).toBe("First");
        expect(await gateOf(working)).toBe(0);
    });

    it("keeps a trashed chat's statements within a Worker invocation's 50, with a full page of share rows and its card", async () => {
        const threadId = await newThread();

        await share(threadId);

        for (let index = 0; index < 9; index += 1) {
            await insertRow(threadId, markerAged(`earlier-${String(index)}`, 1000), NOW);
        }

        const before = (await rowCountOf(threadId)) + (await cardCountOf(threadId));
        const { cost } = await measureDb(async () => await run(async (ctx) => await ctx.runMutation(softDeleteThread, { threadId })));
        const deleted = before - (await rowCountOf(threadId)) - (await cardCountOf(threadId));

        expect(await cardsOf(threadId)).toHaveLength(0);
        // A delete counts two statements: the measured ones plus one more per global row removed.
        expect(cost.global + deleted).toBeLessThanOrEqual(50);
    });

    it("stays when one way of sharing ends and the chat is not gone: unsharing the organization leaves the card for the sweep", async () => {
        const threadId = await newThread();

        await share(threadId);
        await share(threadId, false);

        expect(await cardsOf(threadId)).toHaveLength(1);
    });

    describe("the sweep", () => {
        it("removes an old card nothing references, keeps a young one, and keeps one a grant, a pending invite or a current share still names", async () => {
            const orphan = await newThread();
            const granted = await newThread();
            const invited = await newThread();
            const current = await newThread();
            const expired = await newThread();

            for (const threadId of [orphan, granted, invited, current, expired]) {
                await run(
                    async (ctx) =>
                        await ctx.db.insert("threadShareCards", { lastActivityAt: NOW, ownerId: OWNER, threadId: threadId as never, updatedAt: NOW }),
                );
            }

            await run(async (ctx) => {
                await ctx.db.insert("threadAccess", {
                    grantedAt: NOW,
                    grantedBy: OWNER,
                    ownerId: OWNER,
                    permission: "read",
                    revision: 1,
                    threadId: granted as never,
                    userId: MEMBER,
                });
                await ctx.db.insert("threadInvites", {
                    expiresAt: NOW + AGED * 10,
                    invitedBy: OWNER,
                    invitedEmail: "x@example.com",
                    inviteToken: "pending-token",
                    ownerId: OWNER,
                    permission: "read",
                    status: "pending",
                    threadId: invited as never,
                });
                await ctx.db.insert("threadInvites", {
                    expiresAt: NOW + 1,
                    invitedBy: OWNER,
                    invitedEmail: "y@example.com",
                    inviteToken: "lapsed-token",
                    ownerId: OWNER,
                    permission: "read",
                    status: "pending",
                    threadId: expired as never,
                });
            });
            await run(async (ctx) => await ctx.db.patch("threads", current as never, { orgSharedWith: ORG, orgShareId: markerAged("live", 0) }));
            await insertRow(current, markerAged("live", 0), NOW);

            // Young: nothing goes yet, however unreferenced.
            await run(async (ctx) => await ctx.runMutation(sweepShareCards, {}));
            expect(await cardCountOf(orphan)).toBe(1);

            vi.setSystemTime(NOW + AGED);
            await sweepAll();

            expect(await cardCountOf(orphan)).toBe(0);
            expect(await cardCountOf(expired)).toBe(0);
            expect(await cardCountOf(granted)).toBe(1);
            expect(await cardCountOf(invited)).toBe(1);
            expect(await cardCountOf(current)).toBe(1);
        });

        it("ages a card by the last time a writer made or reused it, so a re-share of an old card is not swept under it", async () => {
            const reused = await newThread();
            const idle = await newThread();

            await run(
                async (ctx) => await ctx.db.insert("threadShareCards", { lastActivityAt: NOW, ownerId: OWNER, threadId: reused as never, updatedAt: NOW }),
            );
            await run(async (ctx) => await ctx.db.insert("threadShareCards", { lastActivityAt: NOW, ownerId: OWNER, threadId: idle as never, updatedAt: NOW }));

            // Created long ago, reused by a share a moment ago: the writer set `updatedAt`.
            vi.setSystemTime(NOW + AGED);
            await run(async (ctx) => {
                const card = await ctx.db.threadShareCards.findFirst({ where: { threadId: reused } });

                await ctx.db.patch("threadShareCards", card._id, { updatedAt: NOW + AGED - 1000 });
            });
            await run(async (ctx) => await ctx.runMutation(sweepShareCards, {}));

            expect(await cardCountOf(reused)).toBe(1);
            expect(await cardCountOf(idle)).toBe(0);
        });

        it("takes the title off a card whose chat is locked even when the chat has no gate (a gate write that failed), kept young or referenced", async () => {
            const gateless = await newThread({ lockedAt: NOW, title: "Secret" });
            const youngLocked = await newThread({ lockedAt: NOW, title: "Secret too" });

            await run(async (ctx) => {
                await ctx.db.insert("threadShareCards", { lastActivityAt: NOW, ownerId: OWNER, threadId: gateless as never, title: "Secret", updatedAt: NOW });
                await ctx.db.insert("threadShareCards", {
                    lastActivityAt: NOW,
                    ownerId: OWNER,
                    threadId: youngLocked as never,
                    title: "Secret too",
                    updatedAt: NOW,
                });
                await ctx.db.insert("threadInvites", {
                    expiresAt: NOW + AGED * 10,
                    invitedBy: OWNER,
                    invitedEmail: "kept@example.com",
                    inviteToken: "kept-token",
                    ownerId: OWNER,
                    permission: "read",
                    status: "pending",
                    threadId: gateless as never,
                });
            });
            // One is old (kept by its pending invite), one young: both lose the title.
            vi.setSystemTime(NOW + AGED);
            await run(async (ctx) => {
                const card = await ctx.db.threadShareCards.findFirst({ where: { threadId: youngLocked } });

                await ctx.db.patch("threadShareCards", card._id, { updatedAt: NOW + AGED });
            });
            await sweepAll();

            expect(await cardProp(gateless, "title")).toBeUndefined();
            expect(await cardProp(youngLocked, "title")).toBeUndefined();
        });

        it("keeps a card whose invite or grant expires at this very millisecond, and removes it one millisecond later", async () => {
            const invited = await newThread();
            const granted = await newThread();

            for (const threadId of [invited, granted]) {
                await run(
                    async (ctx) =>
                        await ctx.db.insert("threadShareCards", { lastActivityAt: NOW, ownerId: OWNER, threadId: threadId as never, updatedAt: NOW }),
                );
            }

            await run(async (ctx) => {
                await ctx.db.insert("threadInvites", {
                    expiresAt: NOW + AGED,
                    invitedBy: OWNER,
                    invitedEmail: "edge@example.com",
                    inviteToken: "edge-token",
                    ownerId: OWNER,
                    permission: "read",
                    status: "pending",
                    threadId: invited as never,
                });
                await ctx.db.insert("threadAccess", {
                    expiresAt: NOW + AGED,
                    grantedAt: NOW,
                    grantedBy: OWNER,
                    ownerId: OWNER,
                    permission: "read",
                    revision: 1,
                    threadId: granted as never,
                    userId: MEMBER,
                });
            });

            vi.setSystemTime(NOW + AGED);
            await run(async (ctx) => await ctx.runMutation(sweepShareCards, {}));

            expect(await cardCountOf(invited)).toBe(1);
            expect(await cardCountOf(granted)).toBe(1);

            vi.setSystemTime(NOW + AGED + 1);
            await run(async (ctx) => await ctx.runMutation(sweepShareCards, {}));

            expect(await cardCountOf(invited)).toBe(0);
            expect(await cardCountOf(granted)).toBe(0);
        });

        it("pages past a heap of expired invites: it removes the card when all of them are expired, and keeps it when a valid one is behind them", async () => {
            const allExpired = await newThread();
            const oneValid = await newThread();
            const heap = 5;

            for (const threadId of [allExpired, oneValid]) {
                await run(
                    async (ctx) =>
                        await ctx.db.insert("threadShareCards", { lastActivityAt: NOW, ownerId: OWNER, threadId: threadId as never, updatedAt: NOW }),
                );
            }

            await run(async (ctx) => {
                for (const [threadId, valid] of [
                    [allExpired, 0],
                    [oneValid, 1],
                ] as const) {
                    for (let index = 0; index < heap + valid; index += 1) {
                        await ctx.db.insert("threadInvites", {
                            expiresAt: NOW + (index < heap ? 1 : AGED * 10),
                            invitedBy: OWNER,
                            invitedEmail: `${threadId}-${String(index)}@example.com`,
                            inviteToken: `${threadId}-token-${String(index)}`,
                            ownerId: OWNER,
                            permission: "read",
                            status: "pending",
                            threadId: threadId as never,
                        });
                    }
                }
            });

            vi.setSystemTime(NOW + AGED);
            await run(async (ctx) => await ctx.runMutation(sweepShareCards, {}));

            expect(await cardCountOf(allExpired)).toBe(0);
            expect(await cardCountOf(oneValid)).toBe(1);
        });

        it("keeps a card whose share row names another marker once its chat is shared by nothing else, then removes it", async () => {
            const threadId = await newThread();

            await run(
                async (ctx) => await ctx.db.insert("threadShareCards", { lastActivityAt: NOW, ownerId: OWNER, threadId: threadId as never, updatedAt: NOW }),
            );
            await run(async (ctx) => await ctx.db.patch("threads", threadId as never, { orgSharedWith: ORG, orgShareId: "current" }));
            await insertRow(threadId, "an-older-share", NOW);
            vi.setSystemTime(NOW + AGED);
            await run(async (ctx) => await ctx.runMutation(sweepShareCards, {}));

            expect(await cardCountOf(threadId)).toBe(0);
        });

        it("waits out an account merge, and removes the chat's card once its thread is gone", async () => {
            const gone = await newThread();

            await run(async (ctx) => await ctx.db.insert("threadShareCards", { lastActivityAt: NOW, ownerId: OWNER, threadId: gone as never, updatedAt: NOW }));
            await run(async (ctx) => await ctx.db.delete("threads", gone as never));
            vi.setSystemTime(NOW + AGED);

            const marker = await run(async (ctx) => await ctx.db.insert("accountMoves", { createdAt: NOW + AGED, kind: "merging", userId: OWNER }));

            await run(async (ctx) => await ctx.runMutation(sweepShareCards, {}));
            expect(await cardCountOf(gone)).toBe(1);

            await run(async (ctx) => await ctx.db.delete("accountMoves", marker));
            await run(async (ctx) => await ctx.runMutation(sweepShareCards, {}));
            expect(await cardCountOf(gone)).toBe(0);
        });
    });

    describe("the discovery pass", () => {
        const discover = async () =>
            await drain(async () => await run(async (ctx) => await ctx.runMutation(discoverShareCards, {})), {
                "agent_share_card_jobs:discoverShareCardsContinue": discoverShareCardsContinue,
            });
        const pendingInvite = (threadId: string, token: string, expiresAt = NOW + AGED) => {
            return {
                expiresAt,
                invitedBy: OWNER,
                invitedEmail: `${token}@example.com`,
                inviteToken: token,
                ownerId: OWNER,
                permission: "read" as const,
                status: "pending" as const,
                threadId: threadId as never,
            };
        };

        it("gives a card and a gate to a chat whose invite was written and whose gate never was", async () => {
            const threadId = await newThread({ title: "Invited" });

            await run(async (ctx) => await ctx.db.insert("threadInvites", pendingInvite(threadId, "ungated")));
            expect(await gateOf(threadId)).toBeUndefined();

            await discover();

            expect(await cardFieldsOf(threadId)).toEqual({ lastActivityAt: NOW, ownerId: OWNER, threadId, title: "Invited", updatedAt: NOW });
            expect(await gateOf(threadId)).toBe(0);
        });

        it("gives the gate to a chat that has a stale card and no gate, for a live grant and for a current share", async () => {
            const granted = await newThread({ title: "Fresh" });
            const shared = await newThread({ title: "Fresh too" });

            for (const threadId of [granted, shared]) {
                await run(
                    async (ctx) =>
                        await ctx.db.insert("threadShareCards", {
                            lastActivityAt: NOW,
                            ownerId: OWNER,
                            threadId: threadId as never,
                            title: "Stale",
                            updatedAt: NOW,
                        }),
                );
            }

            await run(async (ctx) => {
                await ctx.db.insert("threadAccess", {
                    grantedAt: NOW,
                    grantedBy: OWNER,
                    ownerId: OWNER,
                    permission: "read",
                    revision: 1,
                    threadId: granted as never,
                    userId: MEMBER,
                });
                await ctx.db.patch("threads", shared as never, { orgSharedWith: ORG, orgShareId: markerAged("live", 0) });
            });
            await insertRow(shared, markerAged("live", 0), NOW);
            await discover();

            expect(await cardProp(granted, "title")).toBe("Fresh");
            expect(await cardProp(shared, "title")).toBe("Fresh too");
            expect(await gateOf(granted)).toBe(0);
            expect(await gateOf(shared)).toBe(0);
        });

        it("writes no title for a locked chat, and leaves alone an expired invite, a share row of another marker and a chat that already has its gate", async () => {
            const locked = await newThread({ lockedAt: NOW, title: "Secret" });
            const expired = await newThread();
            const replaced = await newThread({ orgSharedWith: ORG, orgShareId: "current" });
            const gated = await newThread({ shareCard: 0, title: "Gated" });

            await run(async (ctx) => {
                await ctx.db.insert("threadInvites", pendingInvite(locked, "locked-invite"));
                await ctx.db.insert("threadInvites", pendingInvite(expired, "expired-invite", NOW - 1));
                await ctx.db.insert("threadInvites", pendingInvite(gated, "gated-invite"));
            });
            await insertRow(replaced, "an-older-share", NOW);
            await discover();

            expect(await cardFieldsOf(locked)).toEqual({ lastActivityAt: NOW, ownerId: OWNER, threadId: locked, title: undefined, updatedAt: NOW });
            expect(await cardsOf(expired)).toHaveLength(0);
            expect(await cardsOf(replaced)).toHaveLength(0);
            // The gated chat is the reconcile pass's: this pass makes nothing for it.
            expect(await cardsOf(gated)).toHaveLength(0);
        });

        it("runs once a day per shard, and skips a chat that already has its gate without writing", async () => {
            const gated = await newThread({ shareCard: 0, title: "Gated" });
            const first = await newThread({ title: "First" });
            const second = await newThread({ title: "Second" });

            await run(async (ctx) => await ctx.db.insert("threadInvites", pendingInvite(gated, "daily-gated")));
            await run(async (ctx) => await ctx.db.insert("threadInvites", pendingInvite(first, "daily-first")));
            await discover();
            expect(await cardCountOf(first)).toBe(1);
            expect(await cardsOf(gated)).toHaveLength(0);

            await run(async (ctx) => await ctx.db.insert("threadInvites", pendingInvite(second, "daily-second", NOW + 3 * 24 * 60 * 60 * 1000)));
            await discover();
            expect(await cardCountOf(second)).toBe(0);

            vi.setSystemTime(NOW + 24 * 60 * 60 * 1000 + 1);
            await discover();
            expect(await cardCountOf(second)).toBe(1);
        });

        it("waits out an account merge, and reaches a reference past the first page by its continuation", async () => {
            const threads: string[] = [];

            for (let index = 0; index < DISCOVER_PAGE + 1; index += 1) {
                const threadId = await newThread();

                threads.push(threadId);
                await run(async (ctx) => await ctx.db.insert("threadInvites", pendingInvite(threadId, `paged-${String(index)}`)));
            }

            const marker = await run(async (ctx) => await ctx.db.insert("accountMoves", { createdAt: NOW, kind: "merging", userId: OWNER }));

            await discover();
            expect(await cardCountOf(threads[0]!)).toBe(0);

            await run(async (ctx) => await ctx.db.delete("accountMoves", marker));
            await discover();

            for (const threadId of threads) {
                expect(await cardCountOf(threadId)).toBe(1);
            }
        });
    });

    describe("the reconcile pass", () => {
        /** One pass over every flagged chat: the first page, then each continuation it scheduled. */
        const reconcile = async () =>
            await drain(async () => await run(async (ctx) => await ctx.runMutation(reconcileShareCards, {})), {
                "agent_share_card_jobs:reconcileShareCardsContinue": reconcileShareCardsContinue,
            });

        it("takes the title off the card of a chat that became locked, temporary or trashed while its job was lost, and refreshes a changed title", async () => {
            const locked = await newThread({ title: "A" });
            const temporary = await newThread({ title: "B" });
            const renamed = await newThread({ title: "C" });

            for (const threadId of [locked, temporary, renamed]) {
                await share(threadId);
            }

            // The harness drops the trigger's job, as a lost handoff would: the writes land, the card does not follow.
            await run(async (ctx) => await ctx.db.patch("threads", locked as never, { lockedAt: NOW }));
            await run(async (ctx) => await ctx.db.patch("threads", temporary as never, { isTemporary: true }));
            await run(async (ctx) => await ctx.db.patch("threads", renamed as never, { title: "C2" }));
            expect(await cardProp(locked, "title")).toBe("A");

            await reconcile();

            expect(await cardProp(locked, "title")).toBeUndefined();
            expect(await cardProp(temporary, "title")).toBeUndefined();
            expect(await cardProp(renamed, "title")).toBe("C2");
        });

        it("takes the title off a locked chat's card even when a page of tombstoned grants leaves its references unknown, and keeps the card and the gate", async () => {
            const threadId = await newThread({ title: "Secret" });

            await share(threadId);
            await share(threadId, false);
            await run(async (ctx) => {
                // A full page of grants being deleted (a negated revision): it proves nothing about the live ones.
                for (let index = 0; index < 4; index += 1) {
                    await ctx.db.insert("threadAccess", {
                        grantedAt: NOW,
                        grantedBy: OWNER,
                        ownerId: OWNER,
                        permission: "read",
                        revision: -1,
                        threadId: threadId as never,
                        userId: `gone-${String(index)}`,
                    });
                }

                await ctx.db.patch("threads", threadId as never, { lockedAt: NOW });
            });
            vi.setSystemTime(NOW + AGED);
            await reconcile();

            expect(await cardProp(threadId, "title")).toBeUndefined();
            expect(await cardsOf(threadId)).toHaveLength(1);
            expect(await gateOf(threadId)).toBe(0);
        });

        it("leaves the card of a gated chat to the reconcile pass, so each shared chat's references are read once a cycle", async () => {
            const gated = await newThread({ shareCard: 0 });

            await run(
                async (ctx) =>
                    await ctx.db.insert("threadShareCards", { lastActivityAt: NOW, ownerId: OWNER, threadId: gated as never, updatedAt: NOW - AGED }),
            );
            await sweepAll();

            expect(await cardCountOf(gated)).toBe(1);
        });

        it("sweeps the card and clears the gate of a busy chat whose 30 grants are all expired, however many there are", async () => {
            const swept = await newThread({ title: "Busy" });
            const reconciled = await newThread({ title: "Busy too" });

            // One chat with no gate (the sweep's), one with a gate (the reconcile pass's).
            await run(
                async (ctx) => await ctx.db.insert("threadShareCards", { lastActivityAt: NOW, ownerId: OWNER, threadId: swept as never, updatedAt: NOW }),
            );
            await share(reconciled);
            await share(reconciled, false);

            for (const threadId of [swept, reconciled]) {
                await run(async (ctx) => {
                    for (let index = 0; index < 30; index += 1) {
                        await ctx.db.insert("threadAccess", {
                            expiresAt: NOW + 1,
                            grantedAt: NOW,
                            grantedBy: OWNER,
                            ownerId: OWNER,
                            permission: "read",
                            revision: 1,
                            threadId: threadId as never,
                            userId: `${threadId}-expired-${String(index)}`,
                        });
                    }
                });
            }

            vi.setSystemTime(NOW + AGED);
            await sweepAll();
            expect(await cardsOf(swept)).toHaveLength(0);

            await reconcile();
            expect(await cardsOf(reconciled)).toHaveLength(0);
            expect(await gateOf(reconciled)).toBeUndefined();
        });

        it("runs once a day per shard: a second run the same day repairs nothing, and the next day's does", async () => {
            const first = await newThread({ title: "Before" });

            await share(first);
            await run(async (ctx) => await ctx.db.patch("threads", first as never, { title: "After one" }));
            await reconcile();
            expect(await cardProp(first, "title")).toBe("After one");

            await run(async (ctx) => await ctx.db.patch("threads", first as never, { title: "After two" }));
            await reconcile();
            expect(await cardProp(first, "title")).toBe("After one");

            vi.setSystemTime(NOW + 24 * 60 * 60 * 1000 + 1);
            await reconcile();
            expect(await cardProp(first, "title")).toBe("After two");
        });

        it("re-owns the card of a chat that moved to another account, and the new owner can then share it again", async () => {
            const threadId = await newThread({ shareCard: 0, title: "Merged" });

            // As a guest's merge leaves a chat: the thread is the survivor's with its gate set, the card still names the guest.
            await run(
                async (ctx) =>
                    await ctx.db.insert("threadShareCards", {
                        lastActivityAt: NOW,
                        ownerId: "guest-x",
                        threadId: threadId as never,
                        title: "Merged",
                        updatedAt: NOW,
                    }),
            );
            await reconcile();
            expect(await cardProp(threadId, "ownerId")).toBe(OWNER);

            // The re-share path too, with a card not yet re-owned: the guarded database would refuse the update.
            const other = await newThread({ shareCard: 0, title: "Other" });

            await run(
                async (ctx) =>
                    await ctx.db.insert("threadShareCards", {
                        lastActivityAt: NOW,
                        ownerId: "guest-x",
                        threadId: other as never,
                        title: "Other",
                        updatedAt: NOW,
                    }),
            );
            await share(other);
            expect(await cardFieldsOf(other)).toEqual({ lastActivityAt: NOW, ownerId: OWNER, threadId: other, title: "Other", updatedAt: NOW });
        });

        it("makes the card again, under the survivor, when the guest's erasure took the card before it was re-owned", async () => {
            const threadId = await newThread({ orgSharedWith: ORG, orgShareId: markerAged("live", 0), shareCard: 0, title: "Merged" });

            await insertRow(threadId, markerAged("live", 0), NOW);
            // No card at all: the guest's erasure deleted it first.
            await reconcile();

            expect(await cardFieldsOf(threadId)).toEqual({ lastActivityAt: NOW, ownerId: OWNER, threadId, title: "Merged", updatedAt: NOW });
        });

        it("makes the card again for a chat that is still shared, after a delete that rolled back took it", async () => {
            const threadId = await newThread({ title: "Kept" });

            await share(threadId);

            const cardId = await cardProp(threadId, "_id");

            await run(async (ctx) => await ctx.db.delete("threadShareCards", cardId));
            expect(await cardsOf(threadId)).toHaveLength(0);

            await reconcile();

            expect(await cardFieldsOf(threadId)).toEqual({ lastActivityAt: NOW, ownerId: OWNER, threadId, title: "Kept", updatedAt: NOW });
        });

        it("cuts a long title on the card, at the writer and in the pass", async () => {
            const long = "x".repeat(CARD_TITLE_MAX + 50);
            const threadId = await newThread({ title: long });

            await share(threadId);
            expect(await cardProp(threadId, "title")).toBe("x".repeat(CARD_TITLE_MAX));

            const cardId = await cardProp(threadId, "_id");

            await run(async (ctx) => await ctx.db.patch("threadShareCards", cardId, { title: long }));
            await reconcile();

            expect(await cardProp(threadId, "title")).toBe("x".repeat(CARD_TITLE_MAX));
        });

        it("clears the gate of a chat nothing shares any more, deleting its old card and keeping a young one", async () => {
            const old = await newThread();
            const young = await newThread();

            for (const threadId of [old, young]) {
                await share(threadId);
                await share(threadId, false);
            }

            vi.setSystemTime(NOW + AGED);
            await run(async (ctx) => {
                const card = await ctx.db.threadShareCards.findFirst({ where: { threadId: young } });

                await ctx.db.patch("threadShareCards", card._id, { updatedAt: NOW + AGED });
            });
            await reconcile();

            expect(await cardsOf(old)).toHaveLength(0);
            expect(await gateOf(old)).toBeUndefined();
            expect(await cardCountOf(young)).toBe(1);
            expect(await gateOf(young)).toBe(0);
        });

        it("waits out an account merge, and pages: a chat past the first page is reached by the scheduled continuation", async () => {
            const threads: string[] = [];

            for (let index = 0; index < RECONCILE_PAGE + 1; index += 1) {
                const threadId = await newThread({ title: `T${String(index)}` });

                await share(threadId);
                await run(async (ctx) => await ctx.db.patch("threads", threadId as never, { title: `New${String(index)}` }));
                threads.push(threadId);
            }

            const marker = await run(async (ctx) => await ctx.db.insert("accountMoves", { createdAt: NOW, kind: "merging", userId: OWNER }));

            await reconcile();
            expect(await cardProp(threads[0]!, "title")).toBe("T0");

            await run(async (ctx) => await ctx.db.delete("accountMoves", marker));
            await reconcile();

            const continuation = harness.scheduler.list().filter((job: any) => job.functionPath === "agent_share_card_jobs:reconcileShareCardsContinue");

            expect(continuation).toHaveLength(1);

            const titles = await Promise.all(threads.map(async (threadId) => await cardProp(threadId, "title")));

            // One page took RECONCILE_PAGE chats; the one past it was reached by the scheduled continuation.
            expect(titles).toEqual(threads.map((_, index) => `New${String(index)}`));
        });
    });

    describe("export and erase", () => {
        it("exports the owner's cards as stored, counts the bytes it read, and pages past one page without losing any", async () => {
            const threads: string[] = [];

            for (let index = 0; index < SHARE_CARDS_EXPORT_PAGE + 2; index += 1) {
                const threadId = await newThread({ title: `T${String(index)}` });

                threads.push(threadId);
                await run(
                    async (ctx) =>
                        await ctx.db.insert("threadShareCards", {
                            lastActivityAt: index,
                            ownerId: OWNER,
                            threadId: threadId as never,
                            title: `T${String(index)}`,
                            updatedAt: NOW,
                        }),
                );
            }

            const other = await newThread();

            await run(async (ctx) => await ctx.db.insert("threadShareCards", { lastActivityAt: 1, ownerId: MEMBER, threadId: other as never, updatedAt: NOW }));

            const first = await run(async (ctx) => await ctx.runQuery(collectShareCardsForExport, { userId: OWNER }));
            const second = await run(async (ctx) => await ctx.runQuery(collectShareCardsForExport, { cursor: first.continueCursor, userId: OWNER }));
            const stored = await run(async (ctx) => await pageOf(ctx.db.threadShareCards.findMany({ where: { ownerId: OWNER } })));

            expect(first.cards).toHaveLength(SHARE_CARDS_EXPORT_PAGE);
            expect(first.continueCursor).toEqual(expect.any(String));
            expect(second.cards).toHaveLength(2);
            expect(second.continueCursor).toBeUndefined();
            expect([...first.cards, ...second.cards].map((card) => card.threadId).toSorted(compareIds)).toEqual(threads.toSorted(compareIds));
            expect([...first.cards, ...second.cards].toSorted((left, right) => left.lastActivityAt - right.lastActivityAt)).toEqual(
                threads.map((threadId, index) => {
                    return { lastActivityAt: index, threadId, title: `T${String(index)}` };
                }),
            );
            expect(first.readBytes + second.readBytes).toBe(
                stored.reduce((total: number, row: unknown) => total + new TextEncoder().encode(JSON.stringify(row)).byteLength, 0),
            );
        });

        it("keeps an erase batch within the grant page's statements with full pages of shares, cards and revisions", async () => {
            const make = async (count: number, body: (threadId: string, index: number) => Promise<unknown>) => {
                for (let index = 0; index < count; index += 1) {
                    await body(await newThread(), index);
                }
            };

            // One more of each than a batch takes, so every page is full: 5 shares, 4 cards, 4 held and 4 given revisions.
            await make(5, async (threadId, index) => await insertRow(threadId, markerAged(`erase-${String(index)}`, 1000)));
            await make(
                4,
                async (threadId) =>
                    await run(
                        async (ctx) =>
                            await ctx.db.insert("threadShareCards", { lastActivityAt: 1, ownerId: OWNER, threadId: threadId as never, updatedAt: NOW }),
                    ),
            );
            await make(
                4,
                async (threadId) =>
                    await run(
                        async (ctx) =>
                            await ctx.db.insert("threadAccessRevisions", { ownerId: "someone", revision: 1, threadId: threadId as never, userId: OWNER }),
                    ),
            );
            await make(
                4,
                async (threadId, index) =>
                    await run(
                        async (ctx) =>
                            await ctx.db.insert("threadAccessRevisions", {
                                ownerId: OWNER,
                                revision: 1,
                                threadId: threadId as never,
                                userId: `grantee-${String(index)}`,
                            }),
                    ),
            );

            const countAll = async () =>
                await run(async (ctx) => {
                    const pages = await Promise.all([
                        pageOf(ctx.db.threadShares.findMany({ where: { ownerId: OWNER } })),
                        pageOf(ctx.db.threadShareCards.findMany({ where: { ownerId: OWNER } })),
                        pageOf(ctx.db.threadAccessRevisions.findMany({ where: { userId: OWNER } })),
                        pageOf(ctx.db.threadAccessRevisions.findMany({ where: { ownerId: OWNER } })),
                    ]);

                    return pages.map((page) => page.length);
                });

            expect(await countAll()).toEqual([5, 4, 4, 4]);

            const { cost, result } = await measureDb(async () => await run(async (ctx) => await eraseGrantRevisionsForUser(ctx, OWNER)));
            const left = await countAll();

            // A batch takes 4 shares, 3 cards and 3 revisions of each kind: the 30-of-32 case.
            expect(left).toEqual([1, 1, 1, 1]);
            expect(result.hasMore).toBe(true);
            const planned = cost.global + (5 - left[0]!) + (4 - left[1]!) + (4 - left[2]!) + (4 - left[3]!);

            expect(planned).toBe(30);
            expect(planned).toBeLessThanOrEqual(GRANT_PAGE_STATEMENTS);
        });

        it("erases the owner's cards, and only theirs", async () => {
            const mine = await newThread();
            const theirs = await newThread();

            await run(async (ctx) => await ctx.db.insert("threadShareCards", { lastActivityAt: 1, ownerId: OWNER, threadId: mine as never, updatedAt: NOW }));
            await run(
                async (ctx) => await ctx.db.insert("threadShareCards", { lastActivityAt: 1, ownerId: MEMBER, threadId: theirs as never, updatedAt: NOW }),
            );

            const result = await run(async (ctx) => await eraseGrantRevisionsForUser(ctx, OWNER));

            expect(result.hasMore).toBe(false);
            expect(await cardCountOf(mine)).toBe(0);
            expect(await cardCountOf(theirs)).toBe(1);
        });
    });
});

describe("the sharing history of an organization share", () => {
    const eventsOf = async (threadId: string): Promise<any[]> =>
        await run(async (ctx) =>
            (await ctx.db.sharingEvents.findMany({ where: { itemId: threadId } })).page.toSorted((left: any, right: any) =>
                left.kind.localeCompare(right.kind),
            ),
        ); // the pinned clock gives every row one time: by kind, share before unshare

    it("records the share and the owner's unshare, once each, and nothing for an unshare of nothing", async () => {
        const threadId = await newThread();

        await share(threadId, false);
        expect(await eventsOf(threadId)).toEqual([]);

        await share(threadId);
        await share(threadId, false);
        await share(threadId, false);

        const rows = await eventsOf(threadId);

        expect(rows.map((row) => row.kind)).toEqual(["thread.org_shared", "thread.org_unshared"]);
        expect(rows[0]).toMatchObject({ actorId: OWNER, levelTo: "read", organizationId: ORG, ownerId: OWNER });
        expect(rows[1]).toMatchObject({ actorId: OWNER, organizationId: ORG, ownerId: OWNER });
        expect(rows[1]).not.toHaveProperty("subjectId");
    });

    it("records an end nobody chose (a chat made stateless, a lock's cleanup) as the system's, with the owner's organization", async () => {
        const stateless = await newThread();
        const locked = await newThread();

        await share(stateless);
        await share(locked);
        await run(async (ctx) => await ctx.runMutation(updateThreadSettings, { patch: { statelessMode: true } as never, threadId: stateless }));
        await run(async (ctx) => await endShareForLock(ctx, locked as never));

        for (const threadId of [stateless, locked]) {
            const rows = await eventsOf(threadId);

            expect(rows.map((row) => row.kind)).toEqual(["thread.org_shared", "thread.org_unshared"]);
            expect(rows[1]).toMatchObject({ actorId: "system", organizationId: ORG, ownerId: OWNER });
        }
    });

    it("counts the history write in the statements a revoke plans, and writes none during an account's erasure", async () => {
        const [counted, erased] = [await newThread(), await newThread()];

        await share(counted);
        await share(erased);

        const withEvent = await run(async (ctx) => await revokeOrgShare(ctx, counted as never));
        const without = await run(async (ctx) => await revokeOrgShare(ctx, erased as never, { record: false }));

        // A read, a delete (two), the thread's rows read, and for the history one more write (two).
        expect(withEvent - without).toBe(2);
        expect((await eventsOf(counted)).map((row) => row.kind)).toEqual(["thread.org_shared", "thread.org_unshared"]);
        expect((await eventsOf(erased)).map((row) => row.kind)).toEqual(["thread.org_shared"]);
    });
});
