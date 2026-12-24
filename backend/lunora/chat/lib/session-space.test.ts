/**
 * The space a session action's model call is in, read from the request's own sign-in. `ctx.user.activeOrganization` reads a grant
 * sign-in (the phone app, the browser extension: `gsid`, no session) as personal, so it is never what decides it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { readerPolicySpace, sessionPolicySpace } from "./session-space";

const { callOnShard } = vi.hoisted(() => {
    return { callOnShard: vi.fn() };
});

vi.mock("../../lib/cross-shard", () => {
    return { callOnShard };
});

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

describe("readerPolicySpace", () => {
    const SESSION = { sessionId: "s1" };
    const ORG_CHAT = { organizationId: "chat-org", userId: "owner" };
    const NO_ORG_CHAT = { organizationId: null, userId: "owner" };

    /** The caller's own shard: it answers `local` for the chat read, `gate` for the read gate and `grantOwner` for the grant lookup. */
    const callerCtx = (options: {
        gate?: "denied" | "locked" | "ok";
        grantOwner?: string | null;
        local?: object | null;
        placed?: { organizationId: string | null };
    }) => {
        const runQuery = vi.fn(async (reference: unknown) => {
            const name = JSON.stringify(reference);

            if (name.includes("getSessionOrganizationForCap")) {
                return options.placed ?? { organizationId: null };
            }

            if (name.includes("getGrantOwner")) {
                return options.grantOwner ?? null;
            }

            return name.includes("gateThreadAction") ? { outcome: options.gate ?? "denied" } : (options.local ?? null);
        });

        return { auth: { getIdentity: async () => SESSION }, runQuery } as never;
    };

    /** The owner's shard: it answers `thread` for the row and `gate` for the read gate. */
    const ownerShard = (thread: object | null, gate: "denied" | "locked" | "ok") => {
        callOnShard.mockImplementation(async (reference: unknown) => (JSON.stringify(reference).includes("gateThreadAction") ? { outcome: gate } : thread));
    };

    beforeEach(() => {
        callOnShard.mockReset();
    });

    it("is the session's space when no chat is named", async () => {
        await expect(readerPolicySpace(callerCtx({ placed: { organizationId: "org-1" } }), "user")).resolves.toEqual({ organizationId: "org-1" });
    });

    it("takes the organization of a chat the caller owns, judged by their own membership", async () => {
        const ctx = callerCtx({ local: { ...ORG_CHAT, userId: "user" } });

        await expect(readerPolicySpace(ctx, "user", "t1")).resolves.toEqual({ organizationId: "chat-org", policyUserId: "user" });
    });

    it("asks both read gates to admit an organization reader, which places the space and shows the reader nothing", async () => {
        const local = callerCtx({ gate: "ok", local: ORG_CHAT });

        await readerPolicySpace(local, "reader", "t1");

        expect(JSON.stringify((local as { runQuery: { mock: { calls: unknown[][] } } }).runQuery.mock.calls)).toContain('"allowOrganization":true');

        ownerShard(ORG_CHAT, "ok");
        await readerPolicySpace(callerCtx({ grantOwner: "owner" }), "reader", "t1");

        expect(callOnShard).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ allowOrganization: true }), { shardKey: "owner" });
    });

    it("takes the organization of a shared chat on the owner's shard, judged by the owner's membership", async () => {
        ownerShard(ORG_CHAT, "ok");

        await expect(readerPolicySpace(callerCtx({ grantOwner: "owner" }), "collaborator", "t1")).resolves.toEqual({
            organizationId: "chat-org",
            policyUserId: "owner",
        });
        expect(callOnShard).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ userId: "collaborator" }), { shardKey: "owner" });
    });

    it("keeps the caller's own session space, and the caller as the member, for a readable chat with no organization", async () => {
        ownerShard(NO_ORG_CHAT, "ok");

        await expect(readerPolicySpace(callerCtx({ grantOwner: "owner", placed: { organizationId: "caller-org" } }), "collaborator", "t1")).resolves.toEqual({
            organizationId: "caller-org",
        });
    });

    it("ignores a chat the owner's shard will not let the caller read", async () => {
        ownerShard(ORG_CHAT, "denied");

        await expect(readerPolicySpace(callerCtx({ grantOwner: "owner", placed: { organizationId: "caller-org" } }), "stranger", "t1")).resolves.toEqual({
            organizationId: "caller-org",
        });
    });

    it("ignores a chat no grant leads to, and one that is not found, never reaching another shard", async () => {
        await expect(readerPolicySpace(callerCtx({ placed: { organizationId: "caller-org" } }), "stranger", "t1")).resolves.toEqual({
            organizationId: "caller-org",
        });
        await expect(readerPolicySpace(callerCtx({ grantOwner: "stranger" }), "stranger", "gone")).resolves.toEqual({ organizationId: null });
        expect(callOnShard).not.toHaveBeenCalled();
    });

    it("ignores a chat held on this shard that the caller may not read", async () => {
        await expect(
            readerPolicySpace(callerCtx({ gate: "denied", local: ORG_CHAT, placed: { organizationId: "caller-org" } }), "stranger", "t1"),
        ).resolves.toEqual({
            organizationId: "caller-org",
        });
    });

    it("refuses, never falling back to the session's space, when the owner's shard cannot be read", async () => {
        callOnShard.mockRejectedValue(new Error("shard unavailable"));

        await expect(
            readerPolicySpace(callerCtx({ grantOwner: "owner", placed: { organizationId: "caller-org" } }), "collaborator", "t1"),
        ).rejects.toMatchObject({
            name: "OrganizationModelPolicyError",
        });
    });
});
