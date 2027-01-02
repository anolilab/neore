/* eslint-disable unicorn/no-await-expression-member -- the assertions read one field of an awaited result */
/**
 * The sharing history's own rules: the kinds, who may read a row, what erasure does to the people in it, how long it is kept, and what the
 * export hands back. What each writer records is tested beside the writer (`chat/sharing.accept-invite.test.ts`, `chat/share-token.test.ts`,
 * `chat/snapshots.test.ts`, `agent/org-share.test.ts`).
 */
import { lunoraTest } from "@lunora/testing";
import { v } from "lunorash/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { compareStrings } from "../lib/collections";
import { authMutation, authQuery } from "../lib/crpc";
import { DELETED_USER_MARKER } from "../gdpr/constants";
import schema from "../schema";
import { SHARING_EVENT_KINDS, SHARING_EVENT_RETENTION_MS } from "./events";
import { anonymiseSharingEvents, eraseSharingEventsOfOrganization, ERASE_ROWS_PER_COLUMN, listSharingEventsForExport, ORGANIZATION_ERASE_PAGE } from "./gdpr";
import { RETENTION_PAGE, sweepExpiredSharingEvents } from "./retention";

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

const NOW = 1_900_000_000_000;
const ALICE = "user-alice";
const BOB = "user-bob";
const CAROL = "user-carol";

/** Procedures that forgot their check, as `lib/rls/rls.test.ts` builds them: what is left is the table's policy. */
const leakyList = authQuery
    .input({})
    .output(v.any())
    .query(async ({ ctx }) => (await ctx.db.sharingEvents.findMany({})).page.map((row) => row._id));
const leakyPatch = authMutation
    .input({ id: v.string() })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await ctx.db.patch("sharingEvents", args.id as never, { levelTo: "admin" } as never);

        return null;
    });
const leakyDelete = authMutation
    .input({ id: v.string() })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await ctx.db.delete("sharingEvents", args.id as never);

        return null;
    });
const leakyInsert = authMutation
    .input({ actorId: v.string() })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await ctx.db.insert("sharingEvents", {
            actorId: args.actorId,
            at: NOW,
            itemId: "t",
            itemKind: "thread",
            kind: "thread.made_public",
            ownerId: args.actorId,
        });

        return null;
    });

const DENIED = /denied by policy/u;

let harness: ReturnType<typeof lunoraTest>;

const run = async <T>(body: (ctx: any) => Promise<T>): Promise<T> => await harness.run(body as never);
const as = (userId: string) => harness.withIdentity({ userId } as never);

const insert = async (fields: Record<string, unknown>): Promise<string> =>
    await run(
        async (ctx) =>
            await ctx.db.insert("sharingEvents", {
                actorId: ALICE,
                at: NOW,
                itemId: "thread-1",
                itemKind: "thread",
                kind: "thread.access_changed",
                ownerId: ALICE,
                ...fields,
            }),
    );

const all = async (): Promise<any[]> => await run(async (ctx) => (await ctx.db.sharingEvents.findMany({})).page);

/** Runs a drained mutation until it reports no more. */
const drain = async (userId: string): Promise<number> => {
    for (let round = 1; round <= 20; round += 1) {
        const { hasMore } = (await run(async (ctx) => await ctx.runMutation(anonymiseSharingEvents, { userId }))) as { hasMore: boolean };

        if (!hasMore) {
            return round;
        }
    }

    throw new Error("the erase never finished");
};

beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    vi.useRealTimers();
    harness.close();
});

describe("the kinds", () => {
    it("are the ones the schema accepts, and no other", async () => {
        for (const kind of SHARING_EVENT_KINDS) {
            await expect(insert({ kind })).resolves.toEqual(expect.any(String));
        }

        await expect(insert({ kind: "thread.bogus" })).rejects.toMatchObject({
            code: "VALIDATION_ERROR",
            message: expect.stringContaining("sharingEvents.kind: expected union of 22 member(s) (closest:"),
        });
    });
});

describe("who reads a row", () => {
    it("is the actor, the subject and the owner, and nobody else; no client changes or adds a row of another", async () => {
        const row = await insert({ actorId: ALICE, ownerId: BOB, subjectId: CAROL });

        for (const person of [ALICE, BOB, CAROL]) {
            await expect(as(person).query(leakyList as never, {} as never)).resolves.toEqual([row]);
        }

        await expect(as("user-stranger").query(leakyList as never, {} as never)).resolves.toEqual([]);

        // Not even a row the caller is part of is changed or deleted through a client; no row is added in another's name.
        await expect(as(ALICE).mutation(leakyPatch as never, { id: row } as never)).rejects.toThrow(DENIED);
        await expect(as(ALICE).mutation(leakyDelete as never, { id: row } as never)).rejects.toThrow(DENIED);
        await expect(as(ALICE).mutation(leakyInsert as never, { actorId: BOB } as never)).rejects.toThrow(DENIED);
        expect(await all()).toHaveLength(1);
    });
});

describe("erasing an account", () => {
    it("replaces the account with the marker in every column and keeps the row for the others; a row with no live person left goes", async () => {
        const asActor = await insert({ actorId: ALICE, ownerId: BOB, subjectId: CAROL });
        const asSubject = await insert({ actorId: BOB, ownerId: BOB, subjectId: ALICE });
        const asOwner = await insert({ actorId: BOB, ownerId: ALICE });
        const onlyHers = await insert({ actorId: ALICE, ownerId: ALICE });
        const system = await insert({ actorId: "system", ownerId: ALICE });
        const others = await insert({ actorId: BOB, ownerId: CAROL });

        await drain(ALICE);

        const rows = new Map((await all()).map((row) => [row._id, row]));

        expect(rows.get(asActor)).toMatchObject({ actorId: DELETED_USER_MARKER, ownerId: BOB, subjectId: CAROL });
        expect(rows.get(asSubject)).toMatchObject({ actorId: BOB, subjectId: DELETED_USER_MARKER });
        expect(rows.get(asOwner)).toMatchObject({ actorId: BOB, ownerId: DELETED_USER_MARKER });
        expect(rows.has(onlyHers)).toBe(false);
        expect(rows.has(system)).toBe(false);
        expect(rows.get(others)).toMatchObject({ actorId: BOB, ownerId: CAROL });
        expect(JSON.stringify([...rows.values()])).not.toContain(ALICE);
    });

    it("works a bounded batch at a time, past a page of rows, and a second pass finds nothing", async () => {
        const count = ERASE_ROWS_PER_COLUMN * 3 + 1;

        for (let index = 0; index < count; index += 1) {
            await insert({ actorId: ALICE, ownerId: BOB, subjectId: CAROL });
        }

        expect(await drain(ALICE)).toBeGreaterThan(1);
        expect((await all()).filter((row) => row.actorId === DELETED_USER_MARKER)).toHaveLength(count);
        expect(await drain(ALICE)).toBe(1);
    });
});

describe("the retention sweep", () => {
    it("deletes rows older than 12 months, a page at a time, and keeps the rest", async () => {
        expect(SHARING_EVENT_RETENTION_MS).toBe(365 * 24 * 60 * 60 * 1000);

        const old = NOW - SHARING_EVENT_RETENTION_MS - 1;
        const kept = await insert({ at: NOW - SHARING_EVENT_RETENTION_MS + 60_000 });

        for (let index = 0; index < RETENTION_PAGE + 2; index += 1) {
            await insert({ at: old - index });
        }

        const before = harness.scheduler.list().length;

        await run(async (ctx) => await ctx.runMutation(sweepExpiredSharingEvents, {}));

        expect(await all()).toHaveLength(3);
        expect(harness.scheduler.list()).toHaveLength(before + 1);

        await run(async (ctx) => await ctx.runMutation(sweepExpiredSharingEvents, {}));

        expect((await all()).map((row) => row._id)).toEqual([kept]);
        expect(harness.scheduler.list()).toHaveLength(before + 1);
    });
});

describe("a deleted organization", () => {
    it("takes its rows and no other organization's, a page at a time", async () => {
        for (let index = 0; index < ORGANIZATION_ERASE_PAGE + 1; index += 1) {
            await insert({ organizationId: "org-gone" });
        }

        const kept = await insert({ organizationId: "org-kept" });
        const personal = await insert({});

        await run(async (ctx) => await ctx.runMutation(eraseSharingEventsOfOrganization, { organizationId: "org-gone" }));
        expect(harness.scheduler.list().some((job) => String(job.functionPath).includes("eraseSharingEventsOfOrganization"))).toBe(true);
        await run(async (ctx) => await ctx.runMutation(eraseSharingEventsOfOrganization, { organizationId: "org-gone" }));

        expect((await all()).map((row) => row._id).toSorted(compareStrings)).toEqual([kept, personal].toSorted(compareStrings));
    });
});

describe("the export", () => {
    const page = async (userId: string, role: "actor" | "subject") =>
        (await run(async (ctx) => await ctx.runQuery(listSharingEventsForExport, { cursor: null, role, userId }))) as { page: Record<string, unknown>[] };

    it("lists what the person did and what happened to them, with the other person only as 'another member'", async () => {
        await insert({ actorId: ALICE, kind: "thread.access_removed", levelFrom: "write", ownerId: ALICE, subjectId: BOB });
        await insert({ actorId: CAROL, kind: "thread.access_changed", ownerId: CAROL, subjectId: ALICE, viaAdmin: true });
        await insert({ actorId: ALICE, kind: "thread.invite_accepted", ownerId: BOB, subjectId: ALICE });
        await insert({ actorId: BOB, ownerId: ALICE });

        const asActor = (await page(ALICE, "actor")).page;
        const asSubject = (await page(ALICE, "subject")).page;

        expect(asActor.map((row) => String(row.kind)).toSorted(compareStrings)).toEqual(["thread.access_removed", "thread.invite_accepted"]);
        expect(asActor.find((row) => row.kind === "thread.access_removed")).toMatchObject({ levelFrom: "write", otherParty: "another member", role: "actor" });
        // The row where she is both is exported once, as the actor.
        expect(asActor.find((row) => row.kind === "thread.invite_accepted")).not.toHaveProperty("otherParty");
        expect(asSubject).toHaveLength(1);
        expect(asSubject[0]).toMatchObject({ kind: "thread.access_changed", otherParty: "another member", role: "subject", viaAdmin: true });
        expect(JSON.stringify([asActor, asSubject])).not.toMatch(new RegExp(`${BOB}|${CAROL}`, "u"));
    });
});
