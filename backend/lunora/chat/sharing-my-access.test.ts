/**
 * `getMyThreadAccess`: the light "may I open this chat, and at what level" check. Procedures run as the caller (`withIdentity`), so
 * row-level security is in play. The answer is `{ permission, via }` and nothing else, and every refusal is the one `getThreadAccess` gives.
 *
 * The harness is one database for every shard: routing is not proven here.
 */
import type { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { harnessWithSqlite } from "../../test/better-auth-dates";
import { insertThread } from "../agent/table-writes";
import { compareStrings } from "../lib/collections";
import schema from "../schema";
import { getMyThreadAccess, setThreadOrgShare } from "./sharing";

// The harness gives a trigger no scheduler (`share-card-triggers.harness.ts`).
vi.mock("../agent/share-card-triggers", async (importOriginal) => {
    const { withoutScheduler } = await import("../agent/share-card-triggers.harness");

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

const NOW = new Date("2026-06-01T12:00:00Z").getTime();
const OWNER = "probe-owner";
const READER = "probe-reader";
const WRITER = "probe-writer";
const MEMBER = "probe-member";
const EXPIRED = "probe-expired";
const STRANGER = "probe-stranger";

let harness: ReturnType<typeof lunoraTest>;
let org = "";

const as = (userId: string) => harness.withIdentity({ userId } as never);
const run = <T>(body: (ctx: any) => Promise<T>): Promise<T> => harness.run(body as never);
const keysOf = (answer: unknown): string[] => Object.keys(answer as Record<string, string>).toSorted(compareStrings);
const access = async (threadId: string, userId: string) => await as(userId).query(getMyThreadAccess as never, { threadId } as never);

const newThread = async (extra: Record<string, unknown> = {}): Promise<string> =>
    await run(
        async (ctx) =>
            await insertThread(ctx.db, {
                createdBy: OWNER,
                mode: "text",
                organizationId: org,
                status: "active",
                title: "T",
                updatedAt: NOW,
                userId: OWNER,
                ...extra,
            }),
    );

const grant = async (threadId: string, userId: string, permission: "read" | "write", extra: Record<string, unknown> = {}) =>
    await run(async (ctx) => await ctx.db.insert("threadAccess", { grantedAt: NOW, grantedBy: OWNER, permission, threadId, userId, ...extra }));

const addMember = async (userId: string) =>
    await run(async (ctx) => await ctx.db.insert("member", { createdAt: 0, organizationId: org, role: "member", userId }));

beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    process.env.STORAGE_SIGNING_SECRET = "test-storage-signing-secret";
    ({ harness } = harnessWithSqlite(schema));
    org = (await run(async (ctx) => await ctx.db.insert("organization", { createdAt: 0, name: "Org", slug: "org" }))) as string;
    await addMember(OWNER);
    await addMember(MEMBER);
});

afterEach(() => {
    harness.close();
    vi.useRealTimers();
});

describe("getMyThreadAccess", () => {
    it("answers admin through the owner, and only those two keys", async () => {
        const threadId = await newThread();
        const answer = await access(threadId, OWNER);

        expect(answer).toEqual({ permission: "admin", via: "owner" });
        expect(keysOf(answer)).toEqual(["permission", "via"]);
    });

    it("answers a grantee at the level of their grant", async () => {
        const threadId = await newThread();

        await grant(threadId, READER, "read");
        await grant(threadId, WRITER, "write");

        const read = await access(threadId, READER);
        const write = await access(threadId, WRITER);

        expect(read).toEqual({ permission: "read", via: "grant" });
        expect(write).toEqual({ permission: "write", via: "grant" });
        expect(keysOf(read)).toEqual(["permission", "via"]);
        expect(keysOf(write)).toEqual(["permission", "via"]);
    });

    it("admits an organization member read-only", async () => {
        const threadId = await newThread();

        await as(OWNER).mutation(setThreadOrgShare as never, { share: true, threadId } as never);

        const answer = await access(threadId, MEMBER);

        expect(answer).toEqual({ permission: "read", via: "organization" });
        expect(keysOf(answer)).toEqual(["permission", "via"]);
    });

    it("refuses an expired grant with the refusal getThreadAccess gives", async () => {
        const threadId = await newThread();

        await grant(threadId, EXPIRED, "write", { expiresAt: NOW - 1000 });

        await expect(access(threadId, EXPIRED)).rejects.toMatchObject({ code: "FORBIDDEN", message: "Access denied" });
    });

    it("refuses a caller with no grant, and a member of an organization the chat is not shared with", async () => {
        const threadId = await newThread();

        await expect(access(threadId, STRANGER)).rejects.toMatchObject({ code: "FORBIDDEN", message: "Access denied" });
        await expect(access(threadId, MEMBER)).rejects.toMatchObject({ code: "FORBIDDEN", message: "Access denied" });
    });

    it("refuses a public chat's redacted view: a public viewer cannot open it", async () => {
        const threadId = await newThread({ isPublic: true });

        await expect(access(threadId, STRANGER)).rejects.toMatchObject({ code: "FORBIDDEN", message: "Access denied" });
    });

    it("refuses a non-owner of a locked chat, a live grant included", async () => {
        const threadId = await newThread({ lockedAt: NOW - 1000 });

        await grant(threadId, READER, "read");

        await expect(access(threadId, READER)).rejects.toMatchObject({ code: "FORBIDDEN", message: "Access denied" });
        await expect(access(threadId, STRANGER)).rejects.toMatchObject({ code: "FORBIDDEN", message: "Access denied" });
    });
});
