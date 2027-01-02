/**
 * The collection procedures, run against the real tables: who may file what, the caps, "Snooze all", and "Archive all" with its
 * skips, its single charge and its all-or-nothing write. Every write refuses an impersonating admin; reads stay open.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { measureDb } from "../../../test/db-cost";
import type { Id } from "../../_generated/dataModel";
import { SNOOZE_NO_END } from "../lib/thread-state-logic";

const { archiveFault, guard, impersonation, sessionFrom } = vi.hoisted(() => {
    // Set while a test acts as an admin impersonating the signed-in user.
    const state = { by: undefined as string | undefined };

    return {
        // Makes the Nth archive write of a call throw: a statement budget or a write conflict, in the middle of a batch.
        archiveFault: { at: undefined as number | undefined, calls: 0 },
        guard: vi.fn(async (_context: unknown) => {}),
        impersonation: state,
        sessionFrom: async (context: { auth: { userId?: string | null } }) => {
            const { userId } = context.auth;

            return userId
                ? { activeOrganization: null, email: `${userId}@example.com`, id: userId, impersonatedBy: state.by, isAdmin: false, name: userId, userId }
                : null;
        },
    };
});

vi.mock("../../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
        getSessionUserWithAnonymous: sessionFrom,
    };
});

vi.mock("../../auth", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../../auth")>()),
        getAuthUserIdentity: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { subject: context.auth.userId, userId: context.auth.userId } : null,
    };
});

/** Whether the caller's sign-in is someone else's words (a browser extension's grant). */
const notOwn = vi.hoisted(() => {
    return { value: false };
});

vi.mock("../../auth/lib/caller-session", async (importOriginal) => {
    return { ...(await importOriginal<Record<string, unknown>>()), callerSessionNotOwn: async () => notOwn.value };
});

vi.mock("../../lib/rate-limiter", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../../lib/rate-limiter")>()), rateLimitGuard: guard };
});

vi.mock("../../agent/threads", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../../agent/threads")>();

    return {
        ...actual,
        markThreadArchived: async (...args: Parameters<typeof actual.markThreadArchived>) => {
            archiveFault.calls += 1;

            if (archiveFault.calls === archiveFault.at) {
                throw new Error("write conflict");
            }

            await actual.markThreadArchived(...args);
        },
    };
});

const { default: schema } = await import("../../schema");
const collections = await import("./functions");
const { archiveBlocked } = await import("../../agent/auto-archive");
const { getThreadListDataBatchHandler } = await import("../../agent/threads");
const { patchThread } = await import("../../agent/table-writes");
const { MAX_COLLECTION_MEMBERS, MAX_COLLECTIONS_PER_USER } = await import("./logic");

const OWNER = "user-owner";
const OTHER = "user-other";
const DAY = 86_400_000;
const ALREADY_EXISTS = /already exists/u;
const EMPTY_NAME = /empty/u;
const NAME_TOO_LONG = /exceed 40/u;
const AT_MOST_TWENTY = /at most 20/u;
const WITHIN_A_YEAR = /within a year/u;
const COLLECTION_NOT_FOUND = /Collection not found/u;
const WRITE_CONFLICT = /write conflict/u;
const WHILE_IMPERSONATING = /while impersonating/u;
const byId = (a: string, b: string): number => a.localeCompare(b);

/** The run snapshot a pending approval row carries (`toolApprovalRuns.config`). */
const APPROVAL_CONFIG = {
    autoMediaEnrichment: false,
    mcpServerNames: [],
    model: "m",
    researchDepth: "balanced",
    searchMode: "chat",
    shouldAutoContinue: false,
    toolNames: [],
};

let harness: ReturnType<typeof lunoraTest>;

const as = (userId: string) => harness.withIdentity({ userId } as never);
const asOwner = () => as(OWNER);
const run = async <T>(work: (ctx: any) => Promise<T>): Promise<T> => (await harness.run(work as never)) as T;
const thread = async (id: string) => await run(async (ctx) => await ctx.db.get("threads", id));
const rows = async (table: string) => await run(async (ctx) => await ctx.db.query(table).collect());

const createThread = async (fields: Record<string, unknown> = {}, userId = OWNER): Promise<string> =>
    await run(async (ctx) => await ctx.db.insert("threads", { status: "active", title: "A chat", updatedAt: 1000, userId, ...fields }));

const createCollection = async (name = "Release", userId = OWNER): Promise<string> =>
    ((await as(userId).mutation(collections.createThreadCollection as never, { color: "teal", name } as never)) as { collectionId: string }).collectionId;

const file = async (collectionId: string | null, threadIds: string[], userId = OWNER) =>
    (await as(userId).mutation(collections.setThreadsCollection as never, { collectionId, threadIds } as never)) as {
        applied: string[];
        refused: { code: string; threadId: string }[];
    };

/** A collection holding `count` fresh idle chats of the owner. */
const filled = async (count: number, name = "Release") => {
    const collectionId = await createCollection(name);
    const ids = await Promise.all(Array.from({ length: count }, async (_, index) => await createThread({ title: `Chat ${index}` })));

    await file(collectionId, ids);

    return { collectionId, ids };
};

const archiveAll = async (collectionId: string, userId = OWNER) =>
    (await as(userId).mutation(collections.archiveCollectionThreads as never, { collectionId } as never)) as {
        archived: string[];
        batchAt: number;
        skipped: { code: string; threadId: string }[];
    };

const restoreAll = async (collectionId: string, batchAt: number) =>
    (await asOwner().mutation(collections.restoreCollectionThreads as never, { batchAt, collectionId } as never)) as { restored: string[] };

/** Settles a call to the word ok when it succeeds, else to the message it failed with. */
const outcome = async (call: Promise<unknown>): Promise<string> => {
    try {
        await call;

        return "ok";
    } catch (error) {
        return (error as Error).message;
    }
};

const charges = () => guard.mock.calls.filter(([context]) => (context as { rateLimitKey?: string }).rateLimitKey === "chat/update").length;

beforeEach(() => {
    harness = lunoraTest(schema as never);
    guard.mockClear();
    archiveFault.at = undefined;
    archiveFault.calls = 0;
});

afterEach(() => {
    impersonation.by = undefined;
    harness.close();
});

describe("creating, renaming, pinning and deleting", () => {
    it("creates a collection with a normalised name and refuses a duplicate ignoring case", async () => {
        await createCollection("  Q4   release ");

        expect(await rows("threadCollections")).toMatchObject([{ color: "teal", name: "Q4 release", userId: OWNER }]);
        await expect(createCollection("q4 RELEASE")).rejects.toThrow(ALREADY_EXISTS);
        // Another person's collection of the same name is nobody's business.
        await expect(createCollection("Q4 release", OTHER)).resolves.toBeTypeOf("string");
    });

    it("refuses an empty name, one past 40 characters and a 21st collection", async () => {
        await expect(createCollection(" ".repeat(3))).rejects.toThrow(EMPTY_NAME);
        await expect(createCollection("x".repeat(41))).rejects.toThrow(NAME_TOO_LONG);

        for (let index = 0; index < MAX_COLLECTIONS_PER_USER; index += 1) {
            await createCollection(`Collection ${index}`);
        }

        await expect(createCollection("One too many")).rejects.toThrow(AT_MOST_TWENTY);
    });

    it("renames, recolours, pins and unpins", async () => {
        const collectionId = await createCollection("Release");
        const update = async (args: Record<string, unknown>) =>
            await asOwner().mutation(collections.updateThreadCollection as never, { collectionId, ...args } as never);

        await update({ color: "red", name: "Launch", pinned: true });
        expect(await rows("threadCollections")).toMatchObject([{ color: "red", name: "Launch", pinnedAt: expect.any(Number) }]);

        await update({ pinned: false });
        expect(((await rows("threadCollections")) as Record<string, unknown>[])[0]).not.toHaveProperty("pinnedAt");

        await createCollection("Backend");
        await expect(update({ name: "backend" })).rejects.toThrow(ALREADY_EXISTS);
        await expect(update({ name: "LAUNCH" })).resolves.toBeNull();
    });

    it("takes an icon and a tint, and takes both off again", async () => {
        const { collectionId } = (await asOwner().mutation(
            collections.createThreadCollection as never,
            { color: "blue", icon: "rocket", name: "Release" } as never,
        )) as {
            collectionId: string;
        };
        const update = async (args: Record<string, unknown>) =>
            await asOwner().mutation(collections.updateThreadCollection as never, { collectionId, ...args } as never);

        await update({ tinted: true });
        expect(await rows("threadCollections")).toMatchObject([{ icon: "rocket", tinted: true }]);

        await update({ icon: null, tinted: false });

        const [row] = (await rows("threadCollections")) as Record<string, unknown>[];

        expect(row).not.toHaveProperty("icon");
        expect(row).not.toHaveProperty("tinted");
        await expect(update({ icon: "https://example.com/x.svg" })).rejects.toThrow("Invalid icon name");
    });

    it("answers another person's collection and a missing one the same way", async () => {
        const mine = await createCollection("Mine");
        const theirs = await createCollection("Theirs", OTHER);
        const message = async (collectionId: string) =>
            await outcome(as(OTHER).mutation(collections.updateThreadCollection as never, { collectionId, name: "Taken" } as never));

        expect(await message(mine)).toBe("Collection not found");
        // A well-formed id of a row that never existed answers as the foreign one does.
        await run(async (ctx) => await ctx.db.delete("threadCollections", theirs));
        expect(await message(theirs)).toBe("Collection not found");
    });

    it("dissolves on delete: the chats stay, uncollected, and nothing else about them changes", async () => {
        const { collectionId, ids } = await filled(3);

        await expect(asOwner().mutation(collections.deleteThreadCollection as never, { collectionId } as never)).resolves.toEqual({ released: 3 });

        expect(await rows("threadCollections")).toHaveLength(0);

        for (const id of ids) {
            expect(await thread(id)).toMatchObject({ status: "active", title: expect.stringContaining("Chat"), updatedAt: 1000 });
            expect(await thread(id)).not.toHaveProperty("collectionId");
        }
    });
});

describe("filing chats", () => {
    it("files own lasting root chats and leaves updatedAt alone", async () => {
        const collectionId = await createCollection();
        const id = await createThread();

        expect(await file(collectionId, [id])).toEqual({ applied: [id], refused: [] });
        expect(await thread(id)).toMatchObject({ collectionId, updatedAt: 1000 });
    });

    it("refuses another person's chat, a shared-with-me chat, a branch, a temporary, a stateless and a trashed chat, each with its code", async () => {
        const collectionId = await createCollection();
        const foreign = await createThread({}, OTHER);
        const shared = await createThread({}, OTHER);
        const parent = await createThread();
        const child = await createThread();
        const temporary = await createThread({ isTemporary: true });
        const stateless = await createThread({ statelessMode: true });
        const trashed = await createThread({ deleted: true });
        const good = await createThread();

        await run(async (ctx) => {
            await ctx.db.insert("threadAccess", { grantedAt: 0, grantedBy: OTHER, ownerId: OTHER, permission: "write", threadId: shared, userId: OWNER });
            await ctx.db.insert("threadRelationships", { branchType: "branch", createdAt: 1, parentThreadId: parent, threadId: child, userId: OWNER });
        });

        const answer = await file(collectionId, [foreign, shared, child, temporary, stateless, trashed, good]);

        expect(answer.applied).toEqual([good]);
        expect(Object.fromEntries(answer.refused.map((entry) => [entry.threadId, entry.code]))).toEqual({
            [child]: "not_root",
            [foreign]: "gone",
            [shared]: "gone",
            [stateless]: "stateless",
            [temporary]: "temporary",
            [trashed]: "gone",
        });
        // The refused chats are untouched, the foreign one included.
        expect(await thread(foreign)).not.toHaveProperty("collectionId");
        expect(await thread(shared)).not.toHaveProperty("collectionId");
    });

    it("moves a chat from one collection to another in one call, and takes it out with null", async () => {
        const first = await createCollection("First");
        const second = await createCollection("Second");
        const id = await createThread();

        await file(first, [id]);
        await file(second, [id]);
        expect(await thread(id)).toMatchObject({ collectionId: second });

        await file(null, [id]);
        expect(await thread(id)).not.toHaveProperty("collectionId");
    });

    it("answers a foreign and a missing collection id the same way, and files nothing", async () => {
        const id = await createThread();
        const theirs = await createCollection("Theirs", OTHER);
        const gone = await createCollection("Gone", OWNER);

        await run(async (ctx) => await ctx.db.delete("threadCollections", gone));

        const failure = async (collectionId: string) => await outcome(file(collectionId, [id]));

        expect(await failure(theirs)).toBe("Collection not found");
        expect(await failure(gone)).toBe("Collection not found");
        expect(await thread(id)).not.toHaveProperty("collectionId");
    });

    it("caps a collection at 25 chats, counting trashed members, and files only what fits in one batch", async () => {
        const { collectionId, ids } = await filled(MAX_COLLECTION_MEMBERS - 2);
        const extra = await Promise.all(Array.from({ length: 4 }, async () => await createThread()));
        const answer = await file(collectionId, extra);

        expect(answer.applied).toEqual(extra.slice(0, 2));
        expect(answer.refused).toEqual(
            extra.slice(2).map((threadId) => {
                return { code: "cap", threadId };
            }),
        );

        // A trashed member keeps its place, so a restore can put it back: the collection is still full.
        await run(async (ctx) => await ctx.db.patch("threads", ids[0], { deleted: true }));
        const late = await createThread();

        const full = await file(collectionId, [late]);

        expect(full.refused).toEqual([{ code: "cap", threadId: late }]);

        // Taking one out makes room again; filing a member again is no new member.
        await file(null, [ids[1]!]);
        const again = await file(collectionId, [late, extra[0]!]);

        expect(again.applied).toEqual([late, extra[0]]);
    });

    it("lets a person take a chat out of a collection only when it is their own", async () => {
        const { collectionId, ids } = await filled(1);
        const answer = await file(null, ids, OTHER);

        expect(answer).toEqual({ applied: [], refused: [{ code: "gone", threadId: ids[0] }] });
        expect(await thread(ids[0]!)).toMatchObject({ collectionId });
    });
});

describe("taking a chat out of a collection", () => {
    /** A chat with several optional columns set and the rest unset, as a long-lived one has. */
    const richThread = async (title: string) =>
        await createThread({
            awaitingInput: "question",
            lastReplyAt: 4000,
            model: "m",
            pinnedAt: 3000,
            snoozeChosenAt: 10,
            snoozedUntil: Date.now() + DAY,
            title,
            userTurnCount: 3,
        });

    const withoutCollection = (row: Record<string, unknown>) => Object.fromEntries(Object.entries(row).filter(([key]) => key !== "collectionId"));

    it.each([
        ["setThreadsCollection with null", async (_collectionId: string, ids: string[]) => await file(null, ids)],
        [
            "deleteThreadCollection",
            async (collectionId: string) => await asOwner().mutation(collections.deleteThreadCollection as never, { collectionId } as never),
        ],
    ])("through %s writes the row back exactly as it was, minus the collection", async (_name, takeOut) => {
        const collectionId = await createCollection();
        const ids = [await richThread("One"), await richThread("Two")];

        await file(collectionId, ids);

        const before = await Promise.all(ids.map(async (id) => await thread(id)));

        await takeOut(collectionId, ids);

        for (const [index, id] of ids.entries()) {
            const after = (await thread(id)) as Record<string, unknown>;

            expect(after).not.toHaveProperty("collectionId");
            expect(after).toEqual(withoutCollection(before[index] as Record<string, unknown>));
            // No column was turned into a null by the rewrite.
            expect(Object.values(after)).not.toContain(null);
        }
    });
});

describe("snoozing a collection", () => {
    it("snoozes every active member with one stamp, and skips a trashed or archived one", async () => {
        const { collectionId, ids } = await filled(4);
        const until = Date.now() + DAY;

        await run(async (ctx) => {
            await ctx.db.patch("threads", ids[2], { deleted: true });
            await ctx.db.patch("threads", ids[3], { status: "archived" });
        });

        const answer = (await asOwner().mutation(collections.snoozeCollectionThreads as never, { chosenAt: Date.now(), collectionId, until } as never)) as {
            snoozed: string[];
        };

        expect([...answer.snoozed].toSorted(byId)).toEqual(ids.slice(0, 2).toSorted(byId));

        const [first, second, trashed, archived] = await Promise.all(ids.map(async (id) => await thread(id)));

        expect(first).toMatchObject({ snoozedUntil: until });
        expect(second).toMatchObject({ snoozeChosenAt: (first as { snoozeChosenAt: number }).snoozeChosenAt, snoozedUntil: until });
        expect(trashed).not.toHaveProperty("snoozedUntil");
        expect(archived).not.toHaveProperty("snoozedUntil");
        // The snooze is the members' own: the collection row holds none.
        expect(((await rows("threadCollections")) as Record<string, unknown>[])[0]).not.toHaveProperty("snoozedUntil");
    });

    it("is woken by one member's failure while the others stay snoozed", async () => {
        const { collectionId, ids } = await filled(2);

        await asOwner().mutation(collections.snoozeCollectionThreads as never, { collectionId, until: Date.now() + DAY } as never);
        await run(async (ctx) => await patchThread(ctx.db, ids[0] as Id<"threads">, { status: "error" }));

        expect(await thread(ids[0]!)).not.toHaveProperty("snoozedUntil");
        expect(await thread(ids[1]!)).toHaveProperty("snoozedUntil");
    });

    it("brings every snoozed member back, leaves a newer choice alone, and refuses another person", async () => {
        const { collectionId, ids } = await filled(3);
        const chosenAt = Date.now();
        const unsnooze = async (userId = OWNER, at = chosenAt + 1): Promise<{ unsnoozed: string[] }> =>
            (await as(userId).mutation(collections.unsnoozeCollectionThreads as never, { chosenAt: at, collectionId } as never)) as { unsnoozed: string[] };

        await asOwner().mutation(collections.snoozeCollectionThreads as never, { chosenAt, collectionId, until: SNOOZE_NO_END } as never);
        await run(async (ctx) => await ctx.db.patch("threads", ids[2], { snoozeChosenAt: chosenAt + 60_000 }));

        await expect(unsnooze(OTHER)).rejects.toThrow(COLLECTION_NOT_FOUND);

        const { unsnoozed } = await unsnooze();

        expect([...unsnoozed].toSorted(byId)).toEqual(ids.slice(0, 2).toSorted(byId));
        expect(await thread(ids[0]!)).not.toHaveProperty("snoozedUntil");
        expect(await thread(ids[2]!)).toMatchObject({ snoozedUntil: SNOOZE_NO_END });
        // The rest are awake: a second call has nothing to do for them.
        expect(await unsnooze(OWNER, chosenAt + 2)).toEqual({ unsnoozed: [] });
    });

    it("refuses a time in the past or past a year, and a collection that is not the caller's", async () => {
        const { collectionId } = await filled(1);
        const snooze = async (args: Record<string, unknown>, userId = OWNER) =>
            await as(userId).mutation(collections.snoozeCollectionThreads as never, { collectionId, ...args } as never);

        await expect(snooze({ until: Date.now() - 1000 })).rejects.toThrow(WITHIN_A_YEAR);
        await expect(snooze({ until: Date.now() + 400 * DAY })).rejects.toThrow(WITHIN_A_YEAR);
        await expect(snooze({ until: Date.now() + DAY }, OTHER)).rejects.toThrow(COLLECTION_NOT_FOUND);
    });
});

describe("Archive all", () => {
    it("archives 25 idle members with one archivedAt and ONE rate-limit charge", async () => {
        const { collectionId, ids } = await filled(MAX_COLLECTION_MEMBERS);

        guard.mockClear();

        const { cost, result: answer } = await measureDb(async () => await archiveAll(collectionId));

        // A transaction on the owner's shard: about 18 statements a member (the row, the checks, the two wake leases, the write, the merges
        // and guest links it settles), every one on a shard-local table. None is a D1 round trip, which is what the Worker's statement budget counts.
        expect(cost.global, JSON.stringify(cost.byTable)).toBe(0);
        expect(cost.statements, JSON.stringify(cost.byTable)).toBeLessThanOrEqual(475);
        expect(answer.skipped).toEqual([]);
        expect([...answer.archived].toSorted(byId)).toEqual([...ids].toSorted(byId));
        expect(charges()).toBe(1);

        const stamps = new Set<number>();

        for (const id of ids) {
            const row = (await thread(id)) as { archivedAt: number; collectionId: string; status: string };

            expect(row).toMatchObject({ collectionId, status: "archived" });
            stamps.add(row.archivedAt);
        }

        // Every member carries the batch's stamp: that is what "Restore all" matches on.
        expect([...stamps]).toEqual([answer.batchAt]);
    });

    it("skips a running, a waiting, a locked, a guest-linked and an already archived member, each with its code, and leaves them as they were", async () => {
        const collectionId = await createCollection();
        const idle = await createThread({ title: "Idle" });
        const cloud = await createThread({ title: "Cloud stream" });
        const host = await createThread({ title: "Host stream" });
        const leased = await createThread({ title: "Wake lease" });
        const waiting = await createThread({ title: "Waiting" });
        const locked = await createThread({ lockedAt: 5, title: "Locked" });
        const guest = await createThread({ title: "Guest link" });
        const done = await createThread({ archivedAt: 777, status: "archived", title: "Done" });
        const now = Date.now();

        await file(collectionId, [idle, cloud, host, leased, waiting, locked, guest, done]);
        await run(async (ctx) => {
            const stream = (threadId: string, producer?: string) =>
                ctx.db.insert("persistentStreams", {
                    expiresAt: now + 600_000,
                    messageId: `m-${threadId}`,
                    ...(producer !== undefined && { producer }),
                    status: "streaming",
                    threadId,
                    userId: OWNER,
                });

            await stream(cloud);
            await stream(host, "host");
            await ctx.db.insert("pullRequestThreads", {
                createdAt: 1,
                kind: "attached",
                number: 1,
                repository: "o/r",
                threadId: leased,
                title: "PR",
                url: "https://example.com/pr/1",
                userId: OWNER,
                watchWakeLeaseUntil: now + 600_000,
            });
            await ctx.db.insert("toolApprovalRuns", {
                approvalId: "a1",
                config: APPROVAL_CONFIG,
                createdAt: now,
                status: "pending",
                threadId: waiting,
                userId: OWNER,
            });
            await ctx.db.insert("threadGuestLinks", { createdAt: 1, expiresAt: now + DAY, linkHash: "h1", threadId: guest, userId: OWNER });
        });

        const answer = await archiveAll(collectionId);

        expect(answer.archived).toEqual([idle]);
        expect(Object.fromEntries(answer.skipped.map((entry) => [entry.threadId, entry.code]))).toEqual({
            [cloud]: "running",
            [done]: "already_archived",
            [guest]: "guest_link",
            [host]: "running",
            [leased]: "running",
            [locked]: "locked",
            [waiting]: "waiting",
        });

        for (const id of [cloud, host, leased, waiting, locked, guest]) {
            expect(await thread(id)).toMatchObject({ status: "active" });
        }

        // The archived member keeps its first stamp, and the live guest link is still there.
        expect(await thread(done)).toMatchObject({ archivedAt: 777 });
        expect(await rows("threadGuestLinks")).toHaveLength(1);
    });

    it("skips a member for each of the three reasons the auto-archive sweep keeps a chat, and archives an idle one", async () => {
        const collectionId = await createCollection();
        const now = Date.now();
        const blockers: Record<string, (threadId: string) => Promise<unknown>> = {
            guest: async (threadId) =>
                await run(
                    async (ctx) => await ctx.db.insert("threadGuestLinks", { createdAt: 1, expiresAt: now + DAY, linkHash: "h", threadId, userId: OWNER }),
                ),
            stream: async (threadId) =>
                await run(
                    async (ctx) =>
                        await ctx.db.insert("persistentStreams", { expiresAt: now + 600_000, messageId: "m", status: "pending", threadId, userId: OWNER }),
                ),
            waiting: async (threadId) =>
                await run(
                    async (ctx) =>
                        await ctx.db.insert("toolApprovalRuns", {
                            approvalId: "a",
                            config: APPROVAL_CONFIG,
                            createdAt: now,
                            status: "pending",
                            threadId,
                            userId: OWNER,
                        }),
                ),
        };

        for (const [name, block] of Object.entries(blockers)) {
            const id = await createThread({ title: name });

            await file(collectionId, [id]);
            await block(id);
            expect(await run(async (ctx) => await archiveBlocked(ctx, id as Id<"threads">)), name).toBe(true);
        }

        const idle = await createThread({ title: "idle" });

        await file(collectionId, [idle]);
        expect(await run(async (ctx) => await archiveBlocked(ctx, idle as Id<"threads">))).toBe(false);

        const answer = await archiveAll(collectionId);

        expect(answer.archived).toEqual([idle]);
        expect(answer.skipped).toHaveLength(3);
    });

    it("skips a member whose status says it is running even with no stream row, and one made temporary after it was filed", async () => {
        const { collectionId, ids } = await filled(3);

        await run(async (ctx) => {
            await ctx.db.patch("threads", ids[0], { status: "running" });
            await ctx.db.patch("threads", ids[1], { isTemporary: true });
        });

        const answer = await archiveAll(collectionId);

        expect(answer.archived).toEqual([ids[2]]);
        expect(Object.fromEntries(answer.skipped.map((entry) => [entry.threadId, entry.code]))).toEqual({ [ids[0]!]: "running", [ids[1]!]: "gone" });
        expect(await thread(ids[1]!)).toMatchObject({ isTemporary: true, status: "active" });
    });

    it("answers a member trashed after it was filed as gone, and never archives it", async () => {
        const { collectionId, ids } = await filled(2);

        await run(async (ctx) => await ctx.db.patch("threads", ids[0], { deleted: true }));

        const answer = await archiveAll(collectionId);

        expect(answer.skipped).toEqual([{ code: "gone", threadId: ids[0] }]);
        expect(answer.archived).toEqual([ids[1]]);
        expect(await thread(ids[0]!)).toMatchObject({ status: "active" });
    });

    it("archives nothing new on a second call: every member comes back already archived, with its first stamp", async () => {
        const { collectionId, ids } = await filled(3);
        const first = await archiveAll(collectionId);
        const second = await archiveAll(collectionId);

        expect(second.archived).toEqual([]);
        expect(second.skipped.map((entry) => entry.code)).toEqual(["already_archived", "already_archived", "already_archived"]);

        for (const id of ids) {
            expect(await thread(id)).toMatchObject({ archivedAt: first.batchAt });
        }
    });

    it("answers another person's collection as a missing one and archives nothing", async () => {
        const { collectionId, ids } = await filled(2);

        await expect(archiveAll(collectionId, OTHER)).rejects.toThrow(COLLECTION_NOT_FOUND);
        expect(await thread(ids[0]!)).toMatchObject({ status: "active" });
    });

    it("leaves every member active when a write throws in the middle of the batch", async () => {
        const { collectionId, ids } = await filled(4);

        archiveFault.at = 3;
        archiveFault.calls = 0;
        await expect(archiveAll(collectionId)).rejects.toThrow(WRITE_CONFLICT);

        for (const id of ids) {
            expect(await thread(id)).toMatchObject({ status: "active" });
            expect(await thread(id)).not.toHaveProperty("archivedAt");
        }

        // A retry is safe: it archives all four.
        archiveFault.at = undefined;

        const retried = await archiveAll(collectionId);

        expect(retried.archived).toHaveLength(4);
    });

    it("withdraws no guest link: a member with a live one is skipped, so only expired links are ever withdrawn", async () => {
        const { collectionId, ids } = await filled(1);

        await run(
            async (ctx) =>
                await ctx.db.insert("threadGuestLinks", { createdAt: 1, expiresAt: Date.now() + DAY, linkHash: "h", threadId: ids[0], userId: OWNER }),
        );

        const answer = await archiveAll(collectionId);

        expect(answer.skipped).toEqual([{ code: "guest_link", threadId: ids[0] }]);
        expect(await rows("threadGuestLinks")).toHaveLength(1);
    });
});

describe("Restore all", () => {
    it("restores exactly the members that batch archived, and leaves one archived again later", async () => {
        const { collectionId, ids } = await filled(3);
        const { batchAt } = await archiveAll(collectionId);

        // One member was brought back by hand and archived again later: its stamp is newer than the batch's.
        await run(async (ctx) => await ctx.db.patch("threads", ids[2], { archivedAt: batchAt + 5000 }));

        const answer = await restoreAll(collectionId, batchAt);

        expect([...answer.restored].toSorted(byId)).toEqual(ids.slice(0, 2).toSorted(byId));
        expect(await thread(ids[0]!)).toMatchObject({ collectionId, status: "active" });
        expect(await thread(ids[2]!)).toMatchObject({ status: "archived" });
    });

    it("leaves a member that left the collection alone, and answers a foreign collection as a missing one", async () => {
        const { collectionId, ids } = await filled(2);
        const { batchAt } = await archiveAll(collectionId);

        await file(null, [ids[0]!]);

        const restored = await restoreAll(collectionId, batchAt);

        expect(restored.restored).toEqual([ids[1]]);
        expect(await thread(ids[0]!)).toMatchObject({ status: "archived" });
        await expect(as(OTHER).mutation(collections.restoreCollectionThreads as never, { batchAt, collectionId } as never)).rejects.toThrow(
            COLLECTION_NOT_FOUND,
        );
    });

    it("is charged once", async () => {
        const { collectionId } = await filled(2);
        const { batchAt } = await archiveAll(collectionId);

        guard.mockClear();
        await restoreAll(collectionId, batchAt);
        expect(charges()).toBe(1);
    });
});

describe("the list read", () => {
    it("leaves out a member that was trashed or made temporary after it was filed, and keeps the rest in", async () => {
        const { ids } = await filled(3);

        await run(async (ctx) => {
            await ctx.db.patch("threads", ids[0], { deleted: true });
            await ctx.db.patch("threads", ids[1], { isTemporary: true });
        });

        const list = await run(async (ctx) => await getThreadListDataBatchHandler(ctx, { userId: OWNER }));

        expect(list.collectedThreads.map((row) => row._id)).toEqual([ids[2]]);
    });

    it("lists an archived member (it keeps its place in the collection) and never another person's collection", async () => {
        const { ids } = await filled(2);

        await createCollection("Theirs", OTHER);
        await run(async (ctx) => await ctx.db.patch("threads", ids[0], { status: "archived" }));

        const list = await run(async (ctx) => await getThreadListDataBatchHandler(ctx, { userId: OWNER }));

        expect(list.collectedThreads).toHaveLength(2);
        expect(list.threadCollections.map((collection) => collection.name)).toEqual(["Release"]);
    });
});

describe("while an admin impersonates the owner", () => {
    it.each([
        ["createThreadCollection", async () => await as(OWNER).mutation(collections.createThreadCollection as never, { color: "teal", name: "Nope" } as never)],
        [
            "updateThreadCollection",
            async (c: string) => await as(OWNER).mutation(collections.updateThreadCollection as never, { collectionId: c, name: "Nope" } as never),
        ],
        ["deleteThreadCollection", async (c: string) => await as(OWNER).mutation(collections.deleteThreadCollection as never, { collectionId: c } as never)],
        [
            "setThreadsCollection",
            async (c: string, t: string) => await as(OWNER).mutation(collections.setThreadsCollection as never, { collectionId: c, threadIds: [t] } as never),
        ],
        [
            "snoozeCollectionThreads",
            async (c: string) => await as(OWNER).mutation(collections.snoozeCollectionThreads as never, { collectionId: c, until: Date.now() + DAY } as never),
        ],
        [
            "unsnoozeCollectionThreads",
            async (c: string) => await as(OWNER).mutation(collections.unsnoozeCollectionThreads as never, { collectionId: c } as never),
        ],
        [
            "archiveCollectionThreads",
            async (c: string) => await as(OWNER).mutation(collections.archiveCollectionThreads as never, { collectionId: c } as never),
        ],
        [
            "restoreCollectionThreads",
            async (c: string) => await as(OWNER).mutation(collections.restoreCollectionThreads as never, { batchAt: 1, collectionId: c } as never),
        ],
    ])("refuses %s and changes nothing", async (_name, call) => {
        const collectionId = await createCollection("Mine");
        const id = await createThread();

        impersonation.by = "admin-1";

        await expect((call as (c: string, t: string) => Promise<unknown>)(collectionId, id)).rejects.toThrow(WHILE_IMPERSONATING);

        impersonation.by = undefined;
        expect(await rows("threadCollections")).toMatchObject([{ name: "Mine" }]);
        expect(await thread(id)).toMatchObject({ status: "active" });
        expect(await thread(id)).not.toHaveProperty("collectionId");
        expect(await thread(id)).not.toHaveProperty("snoozedUntil");
    });

    it("still reads: the list carries the collections and the collected chats", async () => {
        const { collectionId, ids } = await filled(2);

        impersonation.by = "admin-1";

        const list = await run(async (ctx) => await getThreadListDataBatchHandler(ctx, { userId: OWNER }));

        expect(list.threadCollections).toMatchObject([{ _id: collectionId, name: "Release" }]);
        expect(list.collectedThreads.map((row) => row._id).toSorted(byId)).toEqual([...ids].toSorted(byId));
    });
});

describe("a collection's name from a sign-in that is not the owner's own", () => {
    it("is kept as another's words when it creates or renames one, and never for the owner's own", async () => {
        const stored = async (id: string) =>
            ((await rows("threadCollections")) as { _id: string; name: string; nameByOthersAt?: number }[]).find((row) => row._id === id);
        const own = await createCollection("Mine");

        notOwn.value = true;

        try {
            const theirs = await createCollection("Theirs");

            await as(OWNER).mutation(collections.updateThreadCollection as never, { collectionId: own, name: "Renamed" } as never);

            expect(await stored(theirs)).toMatchObject({ nameByOthersAt: expect.any(Number) });
            expect(await stored(own)).toMatchObject({ name: "Renamed", nameByOthersAt: expect.any(Number) });
        } finally {
            notOwn.value = false;
        }

        const later = await createCollection("Later");

        expect(await stored(later)).not.toHaveProperty("nameByOthersAt");
    });
});
