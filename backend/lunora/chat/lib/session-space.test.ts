/**
 * The space a session action's model call is in, read from the request's own sign-in. `ctx.user.activeOrganization` reads a grant
 * sign-in (the phone app, the browser extension: `gsid`, no session) as personal, so it is never what decides it.
 */
import { describe, expect, it, vi } from "vitest";

import { readableThreadId, sessionPolicySpace } from "./session-space";

const THREAD = { organizationId: "thread-org", userId: "owner" };

/** A ctx whose request carries `identity`, whose sign-in is placed in `placed`, and whose thread read answers `thread`. */
const ctxOf = (identity: Record<string, unknown> | null, placed: { organizationId: string | null } | null, thread: object | null = null) =>
    ({
        auth: { getIdentity: async () => identity },
        runQuery: vi.fn(async (reference: unknown) => (JSON.stringify(reference).includes("getSessionOrganizationForCap") ? placed : thread)),
    }) as never;

describe("sessionPolicySpace", () => {
    it("is the organization the web session is in, and the personal space for a session in none", async () => {
        await expect(sessionPolicySpace(ctxOf({ sessionId: "s1" }, { organizationId: "org-1" }), "user")).resolves.toEqual({ organizationId: "org-1" });
        await expect(sessionPolicySpace(ctxOf({ sessionId: "s1" }, { organizationId: null }), "user")).resolves.toEqual({ organizationId: null });
    });

    it("places a grant sign-in by its grant session, which `activeOrganization` cannot", async () => {
        await expect(sessionPolicySpace(ctxOf({ grantSessionId: "g1" }, { organizationId: "org-1" }), "user")).resolves.toEqual({ organizationId: "org-1" });
    });

    it("marks a sign-in the server cannot place as unknown, which no call reads as the personal space", async () => {
        const unplaced = { organizationId: null, organizationUnknown: true };

        await expect(sessionPolicySpace(ctxOf({}, null), "user")).resolves.toEqual(unplaced);
        await expect(sessionPolicySpace(ctxOf(null, null), "user")).resolves.toEqual(unplaced);
        await expect(sessionPolicySpace(ctxOf({ sessionId: "s1" }, null), "user")).resolves.toEqual(unplaced);
    });

    it("takes the space of a chat the caller owns, judged by their own membership", async () => {
        const ctx = ctxOf({ sessionId: "s1" }, { organizationId: null }, { ...THREAD, userId: "user" });

        await expect(sessionPolicySpace(ctx, "user", "t1")).resolves.toEqual({ organizationId: "thread-org", policyUserId: "user" });
    });

    it("ignores a chat that is not the caller's, so naming one cannot pick another space", async () => {
        await expect(sessionPolicySpace(ctxOf({ sessionId: "s1" }, { organizationId: "org-1" }, THREAD), "user", "t1")).resolves.toEqual({
            organizationId: "org-1",
        });
    });

    it("takes the space of a chat the caller was admitted to, judged by the owner's membership", async () => {
        await expect(sessionPolicySpace(ctxOf({ sessionId: "s1" }, { organizationId: null }, THREAD), "collaborator", "t1", true)).resolves.toEqual({
            organizationId: "thread-org",
            policyUserId: "owner",
        });
    });

    it("refuses a chat with no organization of its own when the sign-in could not be placed", async () => {
        const space = await sessionPolicySpace(ctxOf({}, null, { userId: "user" }), "user", "t1");

        expect(space).toMatchObject({ organizationId: null, organizationUnknown: true });
    });

    it("refuses a chat that cannot be read, never answering with the session's space instead", async () => {
        await expect(sessionPolicySpace(ctxOf({ sessionId: "s1" }, { organizationId: "org-1" }, null), "user", "t1")).rejects.toMatchObject({
            name: "OrganizationModelPolicyError",
        });
        await expect(sessionPolicySpace(ctxOf({ sessionId: "s1" }, { organizationId: "org-1" }, null), "collaborator", "t1", true)).rejects.toMatchObject({
            name: "OrganizationModelPolicyError",
        });
    });
});

describe("readableThreadId", () => {
    /** A ctx that answers the thread read with `thread` and the read gate with `outcome`. */
    const readerCtx = (thread: object | null, outcome: "denied" | "locked" | "ok") => {
        const runQuery = vi.fn(async (reference: unknown) => (JSON.stringify(reference).includes("gateThreadAction") ? { outcome } : thread));

        return { ctx: { runQuery } as never, runQuery };
    };

    it("is no chat when none is named", async () => {
        const { ctx, runQuery } = readerCtx(THREAD, "ok");

        await expect(readableThreadId(ctx, "user")).resolves.toBeUndefined();
        expect(runQuery).not.toHaveBeenCalled();
    });

    it("keeps a chat the caller owns without asking the gate", async () => {
        const { ctx, runQuery } = readerCtx({ ...THREAD, userId: "user" }, "denied");

        await expect(readableThreadId(ctx, "user", "t1")).resolves.toBe("t1");
        expect(runQuery).toHaveBeenCalledTimes(1);
    });

    it("keeps a chat another person owns when the caller passes the read gate", async () => {
        await expect(readableThreadId(readerCtx(THREAD, "ok").ctx, "collaborator", "t1")).resolves.toBe("t1");
    });

    it("drops a chat the caller may not read, so naming it picks no space", async () => {
        await expect(readableThreadId(readerCtx(THREAD, "denied").ctx, "stranger", "t1")).resolves.toBeUndefined();
        await expect(readableThreadId(readerCtx(THREAD, "locked").ctx, "stranger", "t1")).resolves.toBeUndefined();
    });

    it("drops a chat that cannot be found, leaving the session's space", async () => {
        const { ctx } = readerCtx(null, "ok");

        await expect(readableThreadId(ctx, "user", "gone")).resolves.toBeUndefined();
    });
});
