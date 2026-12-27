/**
 * The organization policy procedures: only the owner of the active organization
 * writes, any member of it reads, an invalid document is never stored, and a
 * deleted organization's row is removed.
 *
 * Runs on the in-memory harness. The organization role of each caller comes
 * from the `SESSIONS` map below, as in `team.test.ts`.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { jobsQueueMessages } from "../../test/stubs/cloudflare-workers";
import { claimOnce, ORGANIZATION_POLICY_CREATE_CLAIM_TTL_MS, ORGANIZATION_POLICY_CREATE_SCOPE } from "../lib/claim-once";
import schema from "../schema";

const OWNER = "user-owner";
const ADMIN = "user-admin";
const MEMBER = "user-member";
const OUTSIDER = "user-outsider";
const ORG = "org-1";
const OTHER_ORG = "org-2";

const { lockGoneAtDelete, restricted, sessionFrom, sessions, staleRead } = vi.hoisted(() => {
    const sessionByUser = new Map<string, { id: string; role: string } | null>();

    return {
        // Set by a test: the next creation lock this mutation deletes was already deleted by another writer's takeover.
        lockGoneAtDelete: { on: false },
        // Whether the session is one that is not the person's own (impersonated, a grant).
        restricted: { current: false },
        sessionFrom: async (context: { auth: { userId?: string | null } }) => {
            const { userId } = context.auth;

            return userId
                ? { activeOrganization: sessionByUser.get(userId) ?? null, email: `${userId}@example.com`, id: userId, isAdmin: false, name: userId, userId }
                : null;
        },
        sessions: sessionByUser,
        // Set by a test to the policy row as an earlier read saw it; the next policy read in a mutation answers with it.
        // `absent`: the next policy read answers that no row exists, as a read does that ran before another shard's first insert.
        staleRead: { absent: false, current: undefined as undefined | object },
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

vi.mock("../chat/lib/new-chat-mode", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../chat/lib/new-chat-mode")>()), callerRestrictsFull: async () => restricted.current };
});

// The harness runs each mutation in its own transaction, one after another, so it cannot interleave two writers the way
// two shards do. A writer that read a row which another writer then changed is simulated instead: the guard receives the
// mutation's live `ctx.db`, and where a test set `staleRead`, that mutation's policy read answers with the older row
// while the database already holds the newer one.
vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/rate-limiter")>()),
        rateLimitGuard: async (context: any) => {
            const { absent, current: stale } = staleRead;

            const isPolicyWrite = context.rateLimitKey !== "organization/policy";

            if (lockGoneAtDelete.on && !isPolicyWrite) {
                lockGoneAtDelete.on = false;

                const realDelete = context.db.delete.bind(context.db);

                // The row goes between this writer's read and its delete, and the delete of a missing row throws on the live database.
                context.db.delete = async (table: string, id: string) => {
                    if (table === "organizationPolicyCreations") {
                        await realDelete(table, id);

                        throw new Error("Document not found");
                    }

                    return await realDelete(table, id);
                };
            }

            if ((!stale && !absent) || isPolicyWrite) {
                return;
            }

            staleRead.current = undefined;
            staleRead.absent = false;
            context.db.organizationPolicies.findFirst = async () => (absent ? null : stale);
        },
    };
});

const { getOrganizationPolicy, getTelemetryPolicy, listMemberOrganizationPoliciesQuery, setOrganizationPolicy } = await import("./organization-policy");
const { deleteOrganizationPolicy, queueOrganizationPolicyErase, sweepOrphanedOrganizationPolicies, sweepOrphanedPolicyPage } =
    await import("./organization-policy-erase");

let harness: ReturnType<typeof lunoraTest>;

const as = (userId: string) => harness.withIdentity({ userId } as never);

const seed = async <T>(run: (db: any) => Promise<T>): Promise<T> => (await harness.run(async (ctx: any) => await run(ctx.db))) as T;

const rowsOf = async (organizationId: string): Promise<{ _id: string; document: string; retentionChangedAt?: number; revision: number }[]> =>
    await seed(async (db) => {
        const { page } = await db.organizationPolicies.findMany({ where: { organizationId } });

        return page;
    });

const write = async (userId: string, policy: unknown, extra: { retentionConfirmed?: boolean } = {}) =>
    await as(userId).mutation(setOrganizationPolicy as never, { document: typeof policy === "string" ? policy : JSON.stringify(policy), ...extra } as never);

const read = async (userId: string) => await as(userId).query(getOrganizationPolicy as never, {} as never);

const eraseOf = async (organizationId: string): Promise<unknown> =>
    await harness.run(async (context: any) => await context.runMutation(deleteOrganizationPolicy, { organizationId }));

const locksOf = async (organizationId: string): Promise<{ _id: string; createdAt: number }[]> =>
    await seed(async (db) => {
        const { page } = await db.organizationPolicyCreations.findMany({ where: { organizationId } });

        return page;
    });

const forbidden = { code: "FORBIDDEN" };

const POLICY = { models: { allowed: ["model-a"] }, permissionCap: "ask", schemaVersion: 1, settings: { memoryEnabled: { locked: true, value: false } } };

beforeEach(() => {
    harness = lunoraTest(schema as never);
    sessions.clear();
    staleRead.current = undefined;
    staleRead.absent = false;
    lockGoneAtDelete.on = false;
    restricted.current = false;
    sessions.set(OWNER, { id: ORG, role: "owner" });
    sessions.set(ADMIN, { id: ORG, role: "admin" });
    sessions.set(MEMBER, { id: ORG, role: "member" });
    sessions.set(OUTSIDER, { id: OTHER_ORG, role: "member" });
    jobsQueueMessages.length = 0;
});

afterEach(() => {
    harness.close();
});

describe("getTelemetryPolicy", () => {
    const join = async (userId: string, organizationId: string): Promise<void> => {
        await seed(async (db) => await db.insert("member", { createdAt: 0, organizationId, role: "member", userId }));
    };

    const telemetry = async (userId: string, args: { anyOrganization?: boolean } = {}) => await as(userId).query(getTelemetryPolicy as never, args as never);

    it("is off for a member while the active organization's policy says so, and on again once it does not", async () => {
        await join(MEMBER, ORG);

        expect(await telemetry(MEMBER)).toEqual({ off: false, organizationId: ORG });

        await write(OWNER, { ...POLICY, telemetry: "off" });

        expect(await telemetry(MEMBER)).toEqual({ off: true, organizationId: ORG });

        await write(OWNER, POLICY);

        expect(await telemetry(MEMBER)).toEqual({ off: false, organizationId: ORG });
    });

    it("is off when the stored document cannot be read", async () => {
        await join(MEMBER, ORG);
        await seed(
            async (db) =>
                await db.insert("organizationPolicies", {
                    document: '{"schemaVersion":1,"telemetry":"later"}',
                    organizationId: ORG,
                    revision: 1,
                    schemaVersion: 1,
                    updatedAt: 0,
                }),
        );

        expect(await telemetry(MEMBER)).toEqual({ off: true, organizationId: ORG });
    });

    it("asks every organization of a caller who has no active one to report from", async () => {
        await join(MEMBER, ORG);
        await join(MEMBER, OTHER_ORG);
        await write(OWNER, { ...POLICY, telemetry: "off" });
        sessions.set(MEMBER, null);

        expect(await telemetry(MEMBER)).toEqual({ off: false, organizationId: null });
        expect(await telemetry(MEMBER, { anyOrganization: true })).toEqual({ off: true, organizationId: null });
        // Not a member of the organization that turned it off.
        expect(await telemetry(OUTSIDER, { anyOrganization: true })).toEqual({ off: false, organizationId: OTHER_ORG });
    });
});

describe("providers in the stored policy", () => {
    it("is stored and read back, beside the other keys", async () => {
        const policy = { ...POLICY, providers: { allowed: ["openrouter"] } };

        await write(OWNER, policy);

        expect((await read(MEMBER)) as { policy: unknown }).toMatchObject({ organizationId: ORG, policy });
    });

    it("is refused with the model list's rules", async () => {
        await expect(write(OWNER, { providers: { allowed: [] }, schemaVersion: 1 })).rejects.toMatchObject({ code: "BAD_REQUEST" });
        await expect(write(OWNER, { providers: { allowed: ["a", "a"] }, schemaVersion: 1 })).rejects.toMatchObject({ code: "BAD_REQUEST" });
        expect(await rowsOf(ORG)).toHaveLength(0);
    });
});

describe("provider ids on save", () => {
    it("refuses an id no provider has and stores nothing, naming the valid ids", async () => {
        await expect(write(OWNER, { providers: { allowed: ["anthropic"] }, schemaVersion: 1 })).rejects.toMatchObject({
            code: "BAD_REQUEST",
            message: expect.stringContaining("openrouter"),
        });
        await expect(write(OWNER, { providers: { allowed: ["OpenAI"] }, schemaVersion: 1 })).rejects.toMatchObject({ code: "BAD_REQUEST" });
        expect(await rowsOf(ORG)).toHaveLength(0);
    });
});

describe("setOrganizationPolicy", () => {
    it("lets the owner store a policy in the active organization", async () => {
        await expect(write(OWNER, POLICY)).resolves.toEqual({ revision: 1 });

        const rows = await rowsOf(ORG);

        expect(rows).toHaveLength(1);
        expect(JSON.parse(rows[0]!.document)).toEqual(POLICY);
        expect(await rowsOf(OTHER_ORG)).toHaveLength(0);
    });

    it("schedules the check of the organization's members' gateway tokens, so a lowered cap ends them", async () => {
        const before = harness.scheduler.list().length;

        await write(OWNER, POLICY);

        const scheduled = harness.scheduler.list().slice(before);

        expect(scheduled).toHaveLength(1);
        expect(JSON.stringify(scheduled[0])).toContain("fanOutOrganizationHostTokens");
        expect(JSON.stringify(scheduled[0])).toContain(ORG);

        // A refused write schedules nothing.
        await expect(write(MEMBER, POLICY)).rejects.toMatchObject(forbidden);
        expect(harness.scheduler.list()).toHaveLength(before + 1);
    });

    it.each([ADMIN, MEMBER])("refuses %s: only the owner writes", async (userId) => {
        await expect(write(userId, POLICY)).rejects.toMatchObject(forbidden);

        expect(await rowsOf(ORG)).toHaveLength(0);
    });

    it("writes only to the caller's own active organization", async () => {
        sessions.set(OUTSIDER, { id: OTHER_ORG, role: "owner" });

        await write(OUTSIDER, POLICY);

        expect(await rowsOf(ORG)).toHaveLength(0);
        expect(await rowsOf(OTHER_ORG)).toHaveLength(1);
    });

    it("refuses a caller with no active organization", async () => {
        sessions.set(OWNER, null);

        await expect(write(OWNER, POLICY)).rejects.toMatchObject(forbidden);
    });

    it("refuses an anonymous caller", async () => {
        await expect(harness.mutation(setOrganizationPolicy as never, { document: JSON.stringify(POLICY) } as never)).rejects.toMatchObject({
            code: "UNAUTHORIZED",
            message: "Please sign in to continue",
        });
    });

    it("patches the same row on a second write and moves the revision", async () => {
        await write(OWNER, POLICY);
        await expect(write(OWNER, { schemaVersion: 1 })).resolves.toEqual({ revision: 2 });

        const rows = await rowsOf(ORG);

        expect(rows).toHaveLength(1);
        expect(rows[0]!.revision).toBe(2);
        expect(JSON.parse(rows[0]!.document)).toEqual({ schemaVersion: 1 });
    });

    it("updates an unchanged row and moves its revision by one", async () => {
        await write(OWNER, POLICY);

        const [before] = await rowsOf(ORG);

        await expect(write(OWNER, { permissionCap: "off", schemaVersion: 1 })).resolves.toEqual({ revision: before!.revision + 1 });

        const rows = await rowsOf(ORG);

        expect(rows).toHaveLength(1);
        expect(rows[0]!.revision).toBe(2);
        expect(JSON.parse(rows[0]!.document)).toEqual({ permissionCap: "off", schemaVersion: 1 });
    });

    it("refuses a stale update with CONFLICT and keeps the newer document", async () => {
        await write(OWNER, POLICY);

        const [stale] = await rowsOf(ORG);
        const newer = JSON.stringify({ permissionCap: "off", schemaVersion: 1 });

        // Another owner's write commits after this writer read revision 1 and before it writes.
        await seed(async (db) => {
            await db.patch("organizationPolicies", stale!._id, { document: newer, revision: 2 });
        });
        staleRead.current = stale;

        await expect(write(OWNER, { permissionCap: "auto", schemaVersion: 1 })).rejects.toMatchObject({ code: "CONFLICT" });

        const rows = await rowsOf(ORG);

        expect(rows).toHaveLength(1);
        expect(rows[0]!.revision).toBe(2);
        expect(rows[0]!.document).toBe(newer);
        expect(staleRead.current).toBeUndefined();
    });

    // The harness runs each mutation in its own transaction, so it cannot interleave two writers the way two shards do;
    // the interleaving itself is covered by the held-claim test below.
    it("leaves one row when two first writes run at once, the loser updating or being told to retry", async () => {
        const results = await Promise.allSettled([write(OWNER, POLICY), write(OWNER, { permissionCap: "off", schemaVersion: 1 })]);

        expect(results.some((result) => result.status === "fulfilled")).toBe(true);

        for (const result of results) {
            if (result.status === "rejected") {
                expect(result.reason).toMatchObject({ code: "CONFLICT" });
            }
        }

        expect(await rowsOf(ORG)).toHaveLength(1);
    });

    it("answers CONFLICT, and inserts nothing, when another writer holds the create claim and no row exists yet", async () => {
        await harness.run(async (ctx: any) => {
            await claimOnce(ctx, ORGANIZATION_POLICY_CREATE_SCOPE, ORG, ORGANIZATION_POLICY_CREATE_CLAIM_TTL_MS);
        });

        await expect(write(OWNER, POLICY)).rejects.toMatchObject({ code: "CONFLICT" });

        expect(await rowsOf(ORG)).toHaveLength(0);
    });

    it("patches an existing row even while the create claim is still held", async () => {
        await write(OWNER, POLICY);

        await expect(write(OWNER, { schemaVersion: 1 })).resolves.toEqual({ revision: 2 });

        expect(await rowsOf(ORG)).toHaveLength(1);
    });

    it("takes no create claim for a document that is rejected", async () => {
        await expect(write(OWNER, { schemaVersion: 2 })).rejects.toMatchObject({ code: "BAD_REQUEST" });

        await expect(write(OWNER, POLICY)).resolves.toEqual({ revision: 1 });
    });

    it("stores canonical text, whatever the input key order or spacing", async () => {
        await write(OWNER, '{ "permissionCap": "off", "schemaVersion": 1 }');

        const [row] = await rowsOf(ORG);

        expect(row!.document).toBe('{"schemaVersion":1,"permissionCap":"off"}');
    });

    it.each([
        ["an unknown key", { schemaVersion: 1, unknown: true }],
        ["an unknown schemaVersion", { schemaVersion: 2 }],
        ["a wrong type", { permissionCap: 3, schemaVersion: 1 }],
        ["a lock on a key that is not managed", { schemaVersion: 1, settings: { selectedModel: { locked: true, value: true } } }],
        ["text that is not JSON", "{"],
    ])("rejects %s and leaves the stored policy as it was", async (_name, bad) => {
        await write(OWNER, POLICY);

        await expect(write(OWNER, bad)).rejects.toMatchObject({ code: "BAD_REQUEST" });

        const rows = await rowsOf(ORG);

        expect(rows).toHaveLength(1);
        expect(rows[0]!.revision).toBe(1);
        expect(JSON.parse(rows[0]!.document)).toEqual(POLICY);
    });

    it("stores nothing for a first write that is invalid", async () => {
        await expect(write(OWNER, { schemaVersion: 2 })).rejects.toMatchObject({ code: "BAD_REQUEST" });

        expect(await rowsOf(ORG)).toHaveLength(0);
    });
});

describe("retention in the stored policy", () => {
    const withRetention = (archivedDays: number) => {
        return { ...POLICY, retention: { archivedDays } };
    };

    beforeEach(() => {
        vi.useFakeTimers({ now: 1000, toFake: ["Date"] });
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    const confirmed = { retentionConfirmed: true };

    const changedAt = async () => {
        const [row] = await rowsOf(ORG);

        return row?.retentionChangedAt;
    };

    it("moves the time of the change only when the window changes, so notices sent before a change are void", async () => {
        await write(OWNER, withRetention(90), confirmed);
        expect(await changedAt()).toBe(1000);
        expect(await read(MEMBER)).toMatchObject({ policy: withRetention(90) });

        vi.setSystemTime(2000);
        await write(OWNER, { ...withRetention(90), permissionCap: "off" });
        expect(await changedAt()).toBe(1000);

        await write(OWNER, withRetention(30), confirmed);
        expect(await changedAt()).toBe(2000);

        vi.setSystemTime(3000);
        await write(OWNER, POLICY);
        expect(await changedAt()).toBe(3000);
    });

    it("counts a save over a document that no longer parses as a change", async () => {
        await write(OWNER, withRetention(90), confirmed);

        const [row] = await rowsOf(ORG);

        await seed(async (db) => await db.patch("organizationPolicies", row!._id, { document: "{" }));
        vi.setSystemTime(2000);
        await write(OWNER, withRetention(90), confirmed);

        expect(await changedAt()).toBe(2000);
    });

    it("is turned on or changed only by a save that says the owner confirmed it, and carried over or taken back by any", async () => {
        await expect(write(OWNER, withRetention(90))).rejects.toMatchObject({ code: "BAD_REQUEST" });
        await write(OWNER, withRetention(90), confirmed);
        await expect(write(OWNER, withRetention(30))).rejects.toMatchObject({ code: "BAD_REQUEST" });

        expect(await read(MEMBER)).toMatchObject({ policy: withRetention(90), revision: 1 });

        await expect(write(OWNER, { ...withRetention(90), permissionCap: "off" })).resolves.toEqual({ revision: 2 });
        await expect(write(OWNER, POLICY)).resolves.toEqual({ revision: 3 });
    });

    it("is turned on or changed only from the owner's own session, and taken back from any", async () => {
        restricted.current = true;
        await expect(write(OWNER, withRetention(90), confirmed)).rejects.toMatchObject(forbidden);
        expect(await rowsOf(ORG)).toHaveLength(0);

        restricted.current = false;
        await write(OWNER, withRetention(90), confirmed);
        restricted.current = true;
        await expect(write(OWNER, withRetention(30), confirmed)).rejects.toMatchObject(forbidden);

        // The rest of the policy can still be saved, and the deletion turned off.
        await expect(write(OWNER, { ...withRetention(90), permissionCap: "off" })).resolves.toEqual({ revision: 2 });
        await expect(write(OWNER, POLICY)).resolves.toEqual({ revision: 3 });
    });
});

describe("getOrganizationPolicy", () => {
    it.each([OWNER, ADMIN, MEMBER])("lets %s of the organization read the policy and its revision, named for the organization it is of", async (userId) => {
        await write(OWNER, POLICY);

        expect(await read(userId)).toMatchObject({ organizationId: ORG, policy: POLICY, revision: 1 });
    });

    it("answers no policy, named for the organization, while the organization has set none", async () => {
        expect(await read(MEMBER)).toStrictEqual({ canEdit: false, organizationId: ORG, policy: null });
    });

    it("never shows another organization's policy, and names the organization its answer is of", async () => {
        await write(OWNER, POLICY);

        expect(await read(OUTSIDER)).toStrictEqual({ canEdit: false, organizationId: OTHER_ORG, policy: null });
    });

    it("answers no policy for the personal space, named by no organization", async () => {
        await write(OWNER, POLICY);
        sessions.set(MEMBER, null);

        expect(await read(MEMBER)).toStrictEqual({ organizationId: null, policy: null });
    });

    it("follows a rewrite", async () => {
        await write(OWNER, POLICY);
        await write(OWNER, { permissionCap: "off", schemaVersion: 1 });

        expect(await read(MEMBER)).toMatchObject({ policy: { permissionCap: "off", schemaVersion: 1 }, revision: 2 });
    });
});

const compareText = (a: string, b: string): number => a.localeCompare(b);

const writeAgainst = async (userId: string, policy: unknown, extra: { expectedRevision?: number; organizationId?: string }) =>
    await as(userId).mutation(setOrganizationPolicy as never, { document: JSON.stringify(policy), ...extra } as never);

describe("two first saves from different shards", () => {
    it("lets one create the policy and refuses the other with CONFLICT, writing nothing more", async () => {
        await write(OWNER, POLICY);

        // The other owner's shard holds a claim of its own and read no row before the first insert landed.
        await seed(async (db) => {
            const { page } = await db.idempotencyClaims.findMany({ where: { scope: "organization-policy-create" } });

            for (const claim of page) {
                await db.delete("idempotencyClaims", claim._id);
            }
        });
        staleRead.absent = true;

        await expect(writeAgainst(OWNER, { permissionCap: "off", schemaVersion: 1 }, { expectedRevision: 0, organizationId: ORG })).rejects.toMatchObject({
            code: "CONFLICT",
        });

        const rows = await rowsOf(ORG);

        expect(rows).toHaveLength(1);
        expect(JSON.parse(rows[0]!.document)).toEqual(POLICY);
        expect(staleRead.absent).toBe(false);
    });

    it("keeps the one admission to create: a second lock for the organization is refused by the database", async () => {
        await write(OWNER, POLICY);

        expect(await locksOf(ORG)).toHaveLength(1);
        await expect(
            seed(async (db) => {
                await db.insert("organizationPolicyCreations", { createdAt: 1, organizationId: ORG });
            }),
        ).rejects.toMatchObject({ code: "CONFLICT", message: 'unique constraint violation on "organizationPolicyCreations"' });
        expect(await locksOf(ORG)).toHaveLength(1);
    });

    it("refuses a first save while another writer's admission is fresh and no row is there yet, and writes nothing", async () => {
        await seed(async (db) => {
            await db.insert("organizationPolicyCreations", { createdAt: Date.now(), organizationId: ORG });
        });

        await expect(write(OWNER, POLICY)).rejects.toMatchObject({ code: "CONFLICT" });
        expect(await rowsOf(ORG)).toHaveLength(0);
    });

    it("takes over an admission whose writer stopped before inserting the row, once it is older than the claim's lifetime", async () => {
        await seed(async (db) => {
            await db.insert("organizationPolicyCreations", { createdAt: Date.now() - 10 * 60_000, organizationId: ORG });
        });

        await expect(write(OWNER, POLICY)).resolves.toEqual({ revision: 1 });
        expect(await rowsOf(ORG)).toHaveLength(1);
        expect(await locksOf(ORG)).toHaveLength(1);
    });

    it("answers CONFLICT, not an internal error, when the stale admission it takes over was already deleted by another takeover", async () => {
        await seed(async (db) => {
            await db.insert("organizationPolicyCreations", { createdAt: Date.now() - 10 * 60_000, organizationId: ORG });
        });
        lockGoneAtDelete.on = true;

        await expect(write(OWNER, POLICY)).rejects.toMatchObject({ code: "CONFLICT" });
        expect(await rowsOf(ORG)).toHaveLength(0);
    });

    it("removes the admission with the policy when the organization is erased", async () => {
        await write(OWNER, POLICY);
        await eraseOf(ORG);

        expect(await rowsOf(ORG)).toHaveLength(0);
        expect(await locksOf(ORG)).toHaveLength(0);
    });
});

describe("an editor that names what it loaded", () => {
    it("creates the first policy when it expected none (revision 0), and moves on to revision 1", async () => {
        await expect(writeAgainst(OWNER, POLICY, { expectedRevision: 0, organizationId: ORG })).resolves.toEqual({ revision: 1 });
        await expect(writeAgainst(OWNER, { schemaVersion: 1 }, { expectedRevision: 1, organizationId: ORG })).resolves.toEqual({ revision: 2 });
    });

    it("refuses a save over a revision it did not read, with CONFLICT, and keeps the newer document", async () => {
        await write(OWNER, POLICY);
        await write(OWNER, { permissionCap: "off", schemaVersion: 1 });

        await expect(writeAgainst(OWNER, { permissionCap: "auto", schemaVersion: 1 }, { expectedRevision: 1 })).rejects.toMatchObject({ code: "CONFLICT" });

        const rows = await rowsOf(ORG);

        expect(rows).toHaveLength(1);
        expect(rows[0]!.revision).toBe(2);
        expect(JSON.parse(rows[0]!.document)).toEqual({ permissionCap: "off", schemaVersion: 1 });
    });

    it("refuses a first save when a policy exists by now, and a later save when it was deleted", async () => {
        await write(OWNER, POLICY);

        await expect(writeAgainst(OWNER, { schemaVersion: 1 }, { expectedRevision: 0 })).rejects.toMatchObject({ code: "CONFLICT" });
        const [kept, ...others] = await rowsOf(ORG);

        expect(others).toHaveLength(0);
        expect(kept?.revision).toBe(1);

        await eraseOf(ORG);

        await expect(writeAgainst(OWNER, { schemaVersion: 1 }, { expectedRevision: 1 })).rejects.toMatchObject({ code: "CONFLICT" });
        expect(await rowsOf(ORG)).toHaveLength(0);
    });

    it("takes no create claim for a refused first save", async () => {
        await expect(writeAgainst(OWNER, { schemaVersion: 1 }, { expectedRevision: 3 })).rejects.toMatchObject({ code: "CONFLICT" });
        await expect(write(OWNER, POLICY)).resolves.toEqual({ revision: 1 });
    });

    it("refuses an organization other than the session's active one, and stores nothing", async () => {
        await expect(writeAgainst(OWNER, POLICY, { expectedRevision: 0, organizationId: OTHER_ORG })).rejects.toMatchObject(forbidden);

        expect(await rowsOf(ORG)).toHaveLength(0);
        expect(await rowsOf(OTHER_ORG)).toHaveLength(0);
    });

    it("still refuses a non-owner first, whatever it names", async () => {
        await expect(writeAgainst(ADMIN, POLICY, { expectedRevision: 0, organizationId: ORG })).rejects.toMatchObject(forbidden);
        await expect(writeAgainst(MEMBER, POLICY, { expectedRevision: 0, organizationId: ORG })).rejects.toMatchObject(forbidden);

        expect(await rowsOf(ORG)).toHaveLength(0);
    });
});

describe("a stored policy that no longer parses", () => {
    const corrupt = async (): Promise<void> => {
        await seed(async (db) => {
            await db.insert("organizationPolicies", { document: "{ not json", organizationId: ORG, revision: 7, schemaVersion: 1, updatedAt: 9 });
        });
    };

    it("is answered as unreadable with its revision, never as an error or as no policy", async () => {
        await corrupt();

        expect(await read(OWNER)).toStrictEqual({ canEdit: true, organizationId: ORG, policy: null, revision: 7, unreadable: true, updatedAt: 9 });
        expect(await read(MEMBER)).toMatchObject({ canEdit: false, policy: null, revision: 7, unreadable: true });
    });

    it("can be replaced by the owner over its current revision, and by nobody over another", async () => {
        await corrupt();

        await expect(writeAgainst(OWNER, POLICY, { expectedRevision: 3, organizationId: ORG })).rejects.toMatchObject({ code: "CONFLICT" });
        await expect(writeAgainst(OWNER, POLICY, { expectedRevision: 7, organizationId: ORG })).resolves.toEqual({ revision: 8 });
        expect(await read(MEMBER)).toMatchObject({ policy: POLICY, revision: 8 });
        expect((await read(MEMBER)) as { unreadable?: boolean }).not.toHaveProperty("unreadable");
    });
});

describe("canEdit on the policy read", () => {
    it("is true for the owner only, with or without a policy", async () => {
        expect(await read(OWNER)).toMatchObject({ canEdit: true });
        expect(await read(ADMIN)).toMatchObject({ canEdit: false });
        expect(await read(MEMBER)).toMatchObject({ canEdit: false });

        await write(OWNER, POLICY);

        expect(await read(OWNER)).toMatchObject({ canEdit: true, revision: 1 });
        expect(await read(ADMIN)).toMatchObject({ canEdit: false, revision: 1 });
        expect(await read(MEMBER)).toMatchObject({ canEdit: false });
    });
});

describe("listMemberOrganizationPoliciesQuery (the public API's GET /policy)", () => {
    const insertOrganization = async (name: string): Promise<string> =>
        await seed(async (db) => await db.insert("organization", { createdAt: 1, name, slug: name }));
    const join = async (organizationId: string, userId: string, role: string): Promise<void> => {
        await seed(async (db) => {
            await db.insert("member", { createdAt: 1, organizationId, role, userId });
        });
    };
    const policyOf = async (organizationId: string, document: string, revision = 2): Promise<void> => {
        await seed(async (db) => {
            await db.insert("organizationPolicies", { document, organizationId, revision, schemaVersion: 1, updatedAt: 5 });
        });
    };
    const page = async (userId: string, extra: { cursor?: string | null; limit?: number; organizationId?: string } = {}) =>
        (await harness.run(async (context: any) => await context.runQuery(listMemberOrganizationPoliciesQuery, { userId, ...extra }))) as {
            continueCursor: string | null;
            entries: unknown[];
            isDone: boolean;
        };
    const list = async (userId: string, organizationId?: string) => {
        const answer = await page(userId, organizationId ? { organizationId } : {});

        return answer.entries;
    };

    it("answers each organization the user belongs to, with its policy, revision and the user's role", async () => {
        const acme = await insertOrganization("acme");
        const globex = await insertOrganization("globex");
        const hidden = await insertOrganization("hidden");

        await join(acme, MEMBER, "owner");
        await join(globex, MEMBER, "member");
        await join(hidden, OUTSIDER, "owner");
        await policyOf(acme, JSON.stringify(POLICY));
        await policyOf(hidden, JSON.stringify(POLICY));

        const entries = (await list(MEMBER)) as {
            canEdit: boolean;
            organizationId: string;
            policy: unknown;
            revision: number | null;
            role: string;
            unreadable: boolean;
        }[];
        const byId = new Map(entries.map((entry) => [entry.organizationId, entry]));

        expect(entries).toHaveLength(2);
        expect(byId.get(acme)).toMatchObject({ canEdit: true, policy: POLICY, revision: 2, role: "owner", unreadable: false });
        expect(byId.get(globex)).toMatchObject({ canEdit: false, policy: null, revision: null, role: "member", unreadable: false });
        expect(byId.has(hidden)).toBe(false);
    });

    it("answers one organization by id, and nothing for one the user is not a member of", async () => {
        const acme = await insertOrganization("acme");
        const other = await insertOrganization("other");

        await join(acme, MEMBER, "member");
        await join(other, OUTSIDER, "owner");
        await policyOf(other, JSON.stringify(POLICY));

        expect(await list(MEMBER, acme)).toHaveLength(1);
        expect(await list(MEMBER, other)).toEqual([]);
        expect(await list(MEMBER, "no-such-organization")).toEqual([]);
    });

    it("reports a stored policy that no longer parses as unreadable, never as none", async () => {
        const acme = await insertOrganization("acme");

        await join(acme, MEMBER, "member");
        await policyOf(acme, "{ not json", 4);

        expect(await list(MEMBER)).toMatchObject([{ policy: null, revision: 4, unreadable: true }]);
    });

    it("pages through every organization of the user, past a page and past 25 rows, and cuts none", async () => {
        const ids: string[] = [];

        for (let index = 0; index < 30; index += 1) {
            const id = await insertOrganization(`org-${String(index)}`);

            ids.push(id);
            await join(id, MEMBER, "member");
        }

        // At the default page size, and at the largest the query serves whatever is asked for.
        for (const limit of [undefined, 2, 1000]) {
            const seen: string[] = [];
            let cursor: string | null = null;
            let done = false;
            let pages = 0;

            while (!done && pages < 40) {
                const next = await page(MEMBER, { cursor, ...(limit !== undefined && { limit }) });

                expect(next.entries.length).toBeLessThanOrEqual(25);
                seen.push(...next.entries.map((entry) => (entry as { organizationId: string }).organizationId));
                ({ continueCursor: cursor, isDone: done } = next);
                pages += 1;
            }

            expect(done).toBe(true);
            expect(seen.toSorted(compareText)).toEqual(ids.toSorted(compareText));
        }
    });

    it("answers a user with no organization an empty list", async () => {
        expect(await list(MEMBER)).toEqual([]);
    });
});

describe("removing a deleted organization's policy", () => {
    it("deletes that organization's row and no other", async () => {
        await write(OWNER, POLICY);
        sessions.set(OUTSIDER, { id: OTHER_ORG, role: "owner" });
        await write(OUTSIDER, POLICY);

        await eraseOf(ORG);

        expect(await rowsOf(ORG)).toHaveLength(0);
        expect(await rowsOf(OTHER_ORG)).toHaveLength(1);
    });

    it("is a no-op for an organization without a policy, so a redelivery is harmless", async () => {
        await expect(eraseOf(ORG)).resolves.toBeNull();
    });

    it("is queued on __root__", async () => {
        await queueOrganizationPolicyErase(ORG);

        expect(jobsQueueMessages).toStrictEqual([
            { body: { args: { organizationId: ORG }, functionPath: "auth_organization_policy_erase:deleteOrganizationPolicy", shardKey: "__root__" } },
        ]);
    });
});

describe("the reconciliation sweep for policies of deleted organizations", () => {
    const sweep = async (): Promise<void> => {
        await harness.run(async (context: any) => await context.runMutation(sweepOrphanedOrganizationPolicies, {}));
    };

    const insertPolicy = async (organizationId: string, revision = 1): Promise<void> => {
        await seed(async (db) => {
            await db.insert("organizationPolicies", { document: "{}", organizationId, revision, schemaVersion: 1, updatedAt: 1 });
        });
    };

    /** Creates a real organization row and returns the id a policy row names. */
    const insertOrganization = async (name: string): Promise<string> =>
        await seed(async (db) => await db.insert("organization", { createdAt: 1, name, slug: name }));

    /** Delete audits for policy rows, as the audit trigger writes them. */
    const policyDeleteAudits = async (): Promise<unknown[]> =>
        await seed(async (db) => {
            const { page } = await db.documentHistory.findMany({ where: { isDeleted: true, tableName: "organizationPolicies" } });

            return page;
        });

    it("removes a policy whose organization no longer exists and keeps one whose organization does", async () => {
        const existing = await insertOrganization("kept-org");

        await insertPolicy(existing);
        await insertPolicy("deleted-org");

        await sweep();

        expect(await rowsOf(existing)).toHaveLength(1);
        expect(await rowsOf("deleted-org")).toHaveLength(0);
        expect(await policyDeleteAudits()).toHaveLength(1);
    });

    it("removes the creation lock of a deleted organization that has no policy row, and keeps one whose organization exists", async () => {
        const existing = await insertOrganization("kept-org");

        await seed(async (db) => {
            const old = Date.now() - 10 * 60_000;

            await db.insert("organizationPolicyCreations", { createdAt: old, organizationId: existing });
            await db.insert("organizationPolicyCreations", { createdAt: old, organizationId: "deleted-org" });
            // A fresh lock of an organization this read cannot see is a first save in flight: it stays.
            await db.insert("organizationPolicyCreations", { createdAt: Date.now(), organizationId: "in-flight-org" });
        });

        await sweep();

        // The policy pass hands over to the lock pass.
        expect(harness.scheduler.list().map((job: { args: unknown }) => job.args)).toContainEqual({ locks: true });
        // The lock pass is its own scheduled step after the policy pass.
        await harness.run(async (context: any) => await context.runMutation(sweepOrphanedOrganizationPolicies, { locks: true }));

        expect(await locksOf(existing)).toHaveLength(1);
        expect(await locksOf("deleted-org")).toHaveLength(0);
        expect(await locksOf("in-flight-org")).toHaveLength(1);
    });

    it("deletes nothing and writes no audit row on a second run", async () => {
        const existing = await insertOrganization("kept-org");

        await insertPolicy(existing);
        await insertPolicy("deleted-org");
        await sweep();

        const auditsAfterFirst = await policyDeleteAudits();

        await sweep();

        expect(await rowsOf(existing)).toHaveLength(1);
        expect(await policyDeleteAudits()).toHaveLength(auditsAfterFirst.length);
    });

    it("keeps a policy whose organization could not be read", async () => {
        await insertPolicy("deleted-org");

        const deleted = await harness.run(async (context: any) => {
            const failing = new Proxy(context.db, {
                get: (target, property, receiver) =>
                    property === "organization"
                        ? {
                              findFirst: async () => {
                                  throw new Error("organization read failed");
                              },
                          }
                        : Reflect.get(target, property, receiver),
            });

            const result = await sweepOrphanedPolicyPage(failing, undefined);

            return result.deleted;
        });

        expect(deleted).toBe(0);
        expect(await rowsOf("deleted-org")).toHaveLength(1);
        expect(await policyDeleteAudits()).toHaveLength(0);
    });

    it("leaves a row rewritten since it was read", async () => {
        await insertPolicy("deleted-org");

        const deleted = await harness.run(async (context: any) => {
            const rewriting = new Proxy(context.db, {
                get: (target, property, receiver) =>
                    property === "organization"
                        ? {
                              findFirst: async () => {
                                  const { page } = await target.organizationPolicies.findMany({ where: { organizationId: "deleted-org" } });
                                  const [row] = page;

                                  await target.patch("organizationPolicies", row._id, { revision: row.revision + 1 });

                                  return null;
                              },
                          }
                        : Reflect.get(target, property, receiver),
            });

            const result = await sweepOrphanedPolicyPage(rewriting, undefined);

            return result.deleted;
        });

        expect(deleted).toBe(0);
        expect(await rowsOf("deleted-org")).toHaveLength(1);
    });
});
