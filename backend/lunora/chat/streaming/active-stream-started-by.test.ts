/**
 * `getActiveStreamForThread`'s `startedBy`: whose account a teammate's live reply runs on, shown to the owner and to grantees, never
 * to an organization reader (who is told no other person's identity), and left out of the viewer's own run.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../../schema";
import { setThreadOrgShare } from "../sharing";
import { getActiveStreamForThread } from "./index";

// The harness gives a trigger no scheduler (`share-card-triggers.harness.ts`).
vi.mock("../../agent/share-card-triggers", async (importOriginal) => {
    const { withoutScheduler } = await import("../../agent/share-card-triggers.harness");

    return withoutScheduler(await importOriginal());
});

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: null, id: context.auth.userId, isAdmin: false, userId: context.auth.userId } : null,
    };
});

vi.mock("../../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

vi.mock("../../lib/rate-limiter", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../../lib/rate-limiter")>()), rateLimitGuard: async () => undefined };
});

const OWNER = "started-owner";
const WRITER = "started-writer";
const READER = "started-reader";
const MEMBER = "started-member";

let harness: ReturnType<typeof lunoraTest>;
let threadId: string;
let streamId: string;
let org = "";

const run = <T>(body: (ctx: any) => Promise<T>): Promise<T> => harness.run(body as never);
const as = (userId: string) => harness.withIdentity({ userId } as never);
const active = async (userId: string) => await as(userId).query(getActiveStreamForThread as never, { threadId } as never);

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    org = await run(async (ctx) => await ctx.db.insert("organization", { createdAt: 0, name: "Org", slug: "org" }));
    threadId = await run(async (ctx) => await ctx.db.insert("threads", { organizationId: org, status: "active", title: "T", userId: OWNER }));
    streamId = await run(
        async (ctx) =>
            await ctx.db.insert("persistentStreams", {
                expiresAt: Date.now() + 60_000,
                messageId: "prompt",
                status: "streaming",
                streamingConfig: { contentType: "text", model: "test-model" },
                threadId,
                userId: WRITER,
            }),
    );
    await run(
        async (ctx) => await ctx.db.insert("threadAccess", { grantedAt: 1, grantedBy: OWNER, ownerId: OWNER, permission: "read", threadId, userId: READER }),
    );
});

afterEach(() => {
    harness.close();
});

describe("startedBy", () => {
    it("names the teammate whose account a live reply runs on to the owner and to a grantee", async () => {
        expect(await active(OWNER)).toStrictEqual({ startedBy: WRITER, streamId });
        expect(await active(READER)).toStrictEqual({ startedBy: WRITER, streamId });
    });

    it("leaves it out of the run's own viewer", async () => {
        await run(async (ctx) => await ctx.db.patch("persistentStreams", streamId, { userId: OWNER }));

        expect(await active(OWNER)).toStrictEqual({ streamId });
    });

    it("never tells an organization reader whose account a teammate's reply runs on", async () => {
        await run(async (ctx) => await ctx.db.insert("member", { createdAt: 0, organizationId: org, role: "member", userId: OWNER }));
        await run(async (ctx) => await ctx.db.insert("member", { createdAt: 0, organizationId: org, role: "member", userId: MEMBER }));
        await as(OWNER).mutation(setThreadOrgShare as never, { share: true, threadId } as never);

        expect(await active(MEMBER)).toStrictEqual({ streamId });
    });
});
