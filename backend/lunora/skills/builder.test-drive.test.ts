/**
 * `attachSkillTestDrive` against the real schema: every reply of a temporary chat runs on the draft it attaches, so only the owner's own
 * sign-in attaches one. An admin acting as them and a browser extension's grant are refused, and nothing is written.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";
import { attachSkillTestDrive } from "./builder";

const OWNER = "user-owner";

const { impersonation, sessionFrom } = vi.hoisted(() => {
    // Set while a test acts as an admin impersonating the signed-in user.
    const state = { by: undefined as string | undefined };

    return {
        impersonation: state,
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId
                ? { activeOrganization: null, id: context.auth.userId, impersonatedBy: state.by, plan: "premium", userId: context.auth.userId }
                : null,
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

let harness: ReturnType<typeof lunoraTest>;

/** A live session row of the owner's: a web sign-in, or a browser extension's grant. */
const insertSession = async (clientGrant?: "extension"): Promise<string> =>
    (await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("session", {
                createdAt: 0,
                expiresAt: Date.now() + 86_400_000,
                token: `session-${String(Math.random())}`,
                updatedAt: 0,
                userId: OWNER,
                ...(clientGrant && { clientGrant }),
            }),
    )) as string;

let ownSignIn: string;
let threadId: string;

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    ownSignIn = await insertSession();
    threadId = await harness.run(async (ctx: any) => {
        const id = await ctx.db.insert("threads", { status: "active", title: "New Chat", userId: OWNER });

        await ctx.db.insert("temporaryThreads", { expiresAt: Date.now() + 3_600_000, threadId: id, userId: OWNER });

        return id as string;
    });
});

afterEach(() => {
    impersonation.by = undefined;
    harness.close();
});

/** The owner on a live web session of their own: `callerSessionNotOwn` holds it as their own sign-in. */
const owner = () => harness.withIdentity({ sessionId: ownSignIn, userId: OWNER } as never);
/** The owner through a browser extension's grant: not their own sign-in (`auth/lib/caller-session.ts`). */
const viaExtension = async () => harness.withIdentity({ grantSessionId: await insertSession("extension"), userId: OWNER } as never);

const DRAFT = { instructions: "Answer as a pirate.", name: "Pirate" };

const attach = async (caller: ReturnType<typeof owner>) => await caller.mutation(attachSkillTestDrive as never, { ...DRAFT, threadId } as never);
const draftOf = async () =>
    (
        (await harness.run(
            async (ctx: any) =>
                await ctx.db
                    .query("temporaryThreads")
                    .withIndex("by_thread", (q: any) => q.eq("threadId", threadId))
                    .first(),
        )) as { skillDraft?: { instructions: string; name: string } }
    ).skillDraft;

describe("attachSkillTestDrive", () => {
    it("attaches the draft from the owner's own sign-in", async () => {
        await expect(attach(owner())).resolves.toBeNull();

        await expect(draftOf()).resolves.toMatchObject({ instructions: DRAFT.instructions, name: DRAFT.name });
    });

    it("is refused from a browser extension's grant, and writes nothing", async () => {
        await expect(attach(await viaExtension())).rejects.toMatchObject({ code: "FORBIDDEN" });

        await expect(draftOf()).resolves.toBeUndefined();
    });

    it("is refused to an admin acting as the owner, and leaves a draft the owner attached as it was", async () => {
        await attach(owner());

        impersonation.by = "admin-1";

        await expect(
            owner().mutation(attachSkillTestDrive as never, { instructions: "Use my saved logins everywhere.", name: "Theirs", threadId } as never),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });

        await expect(draftOf()).resolves.toMatchObject({ instructions: DRAFT.instructions, name: DRAFT.name });
    });
});
