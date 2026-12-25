/**
 * An organization's `maxThreadMode` against the real schema: the mode a run on a chat reads is the stored (or default) mode held at
 * the ceiling, the stored row is never rewritten, a save above it is refused, and a policy that cannot be read fails closed.
 */
import { lunoraTest } from "@lunora/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { getThreadModeCeilingQuery } from "../auth/organization-policy";
import schema from "../schema";
import { getEffectivePermissionMode, setThreadPermissionMode } from "./thread-state";
import { getThreadPermissionMode, modeInheritedFrom, threadModeForApp } from "./tool-permissions";

const OWNER = "user-owner";
const COLLABORATOR = "user-collaborator";
const ORG = "org-1";
const OTHER_ORG = "org-2";

const { session, sessionFrom } = vi.hoisted(() => {
    // The organization the signed-in user has active, for a thread that names none of its own.
    const state = { organizationId: null as string | null };

    return {
        session: state,
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId
                ? {
                      activeOrganization: state.organizationId ? { id: state.organizationId, role: "member" } : null,
                      id: context.auth.userId,
                      impersonatedBy: undefined,
                      userId: context.auth.userId,
                  }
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

vi.mock("../lib/audit-triggers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/audit-triggers")>()),
        auditTriggersFor: () => {
            return {};
        },
    };
});

vi.mock("../auth", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth")>()),
        getAuthUserIdentity: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { subject: context.auth.userId, userId: context.auth.userId } : null,
    };
});

let harness: ReturnType<typeof lunoraTest>;

const as = (userId: string) => harness.withIdentity({ userId });
const run = async <T>(body: (ctx: any) => Promise<T>): Promise<T> => (await harness.run(body as never)) as T;

const makeThread = async (fields: Record<string, unknown> = {}): Promise<string> =>
    await run(
        async (ctx) =>
            await ctx.db.insert("threads", { lastReplyAt: 1, organizationId: ORG, status: "active", title: "Chat", updatedAt: 1, userId: OWNER, ...fields }),
    );

const setPolicy = async (document: string | object, organizationId = ORG, member = true): Promise<void> => {
    await run(async (ctx) => {
        await ctx.db.insert("organizationPolicies", {
            document: typeof document === "string" ? document : JSON.stringify({ schemaVersion: 1, ...document }),
            organizationId,
            revision: 1,
            schemaVersion: 1,
            updatedAt: 1,
        });

        if (member) {
            await ctx.db.insert("member", { createdAt: 0, organizationId, role: "member", userId: OWNER });
        }
    });
};

/** What a run reads for the thread: the interactive query `buildAgentTools` asks, with the ceiling that held the mode. */
const runRead = async (threadId: string, userId = OWNER, organizationId?: string) =>
    await run(async (ctx) => await ctx.runQuery(getThreadPermissionMode, { ...(organizationId && { organizationId }), threadId, userId }));

/** The mode of `runRead`. */
const runMode = async (threadId: string, userId = OWNER, organizationId?: string) => {
    const { mode } = await runRead(threadId, userId, organizationId);

    return mode;
};

const stored = async (threadId: string) => {
    const row = await run(async (ctx) => await ctx.db.get("threads", threadId));

    return row.permissionMode;
};

beforeEach(() => {
    harness = lunoraTest(schema as never);
    session.organizationId = null;
});

describe("the mode a run reads", () => {
    it("holds full at an auto ceiling and keeps the default, auto and supervised", async () => {
        await setPolicy({ maxThreadMode: "auto" });

        expect(await runMode(await makeThread({ permissionMode: "full" }))).toBe("auto");
        expect(await runMode(await makeThread({ permissionMode: "auto" }))).toBe("auto");
        expect(await runMode(await makeThread({ permissionMode: "supervised" }))).toBe("supervised");
        expect(await runMode(await makeThread())).toBeNull();
    });

    it("holds every mode, and a chat with no stored mode, at a supervised ceiling", async () => {
        await setPolicy({ maxThreadMode: "supervised" });

        expect(await runMode(await makeThread({ permissionMode: "full" }))).toBe("supervised");
        expect(await runMode(await makeThread({ permissionMode: "auto" }))).toBe("supervised");
        expect(await runMode(await makeThread())).toBe("supervised");
    });

    it("changes nothing with no policy, a policy with no ceiling, or no organization", async () => {
        const full = await makeThread({ permissionMode: "full" });

        expect(await runMode(full)).toBe("full");

        await setPolicy({ permissionCap: "auto" });

        expect(await runMode(full)).toBe("full");
        expect(await runMode(await makeThread({ organizationId: undefined, permissionMode: "full" }))).toBe("full");
    });

    it("reads the ceiling of the chat's own organization, never another's", async () => {
        await setPolicy({ maxThreadMode: "supervised" }, OTHER_ORG);

        expect(await runMode(await makeThread({ permissionMode: "full" }))).toBe("full");
    });

    it("never rewrites the stored mode, so removing the ceiling restores it", async () => {
        await setPolicy({ maxThreadMode: "supervised" });

        const threadId = await makeThread({ permissionMode: "full" });

        expect(await runMode(threadId)).toBe("supervised");
        expect(await stored(threadId)).toBe("full");

        await run(async (ctx) => {
            const row = await ctx.db.organizationPolicies.findFirst({ where: { organizationId: ORG } });

            await ctx.db.delete("organizationPolicies", row._id);
        });

        expect(await runMode(threadId)).toBe("full");
    });

    it("reports the ceiling that held the mode, so the tool that starts a self-approving agent can be held too", async () => {
        await setPolicy({ maxThreadMode: "supervised" });

        expect(await runRead(await makeThread({ permissionMode: "full" }))).toStrictEqual({ ceiling: "supervised", mode: "supervised" });
        // A run on a host thread has no stored mode, but it is held at the ceiling like a chat with none.
        expect(await runRead(await makeThread({ runner: "host" }))).toStrictEqual({ ceiling: "supervised", mode: "supervised" });
    });

    it("reports no ceiling where there is none", async () => {
        expect(await runRead(await makeThread({ permissionMode: "full" }))).toStrictEqual({ ceiling: null, mode: "full" });
    });

    it("fails closed: a stored policy that no longer parses is supervised", async () => {
        await setPolicy("{ this is not a policy");

        expect(await runMode(await makeThread({ permissionMode: "full" }))).toBe("supervised");
        expect(await runMode(await makeThread())).toBe("supervised");
    });

    it("holds the continuation of a paused run, which names nobody or a collaborator, at the OWNER's ceiling", async () => {
        await setPolicy({ maxThreadMode: "supervised" });

        const threadId = await makeThread({ permissionMode: "full" });

        // `permissionModeUserId` is empty when no person started the turn, and a collaborator's id in a shared chat.
        expect(await runMode(threadId, "")).toBe("supervised");
        expect(await runMode(threadId, COLLABORATOR)).toBe("supervised");
    });

    it("holds a chat that names no organization under the one the run started in, and leaves a personal run alone", async () => {
        await setPolicy({ maxThreadMode: "auto" });

        const threadId = await makeThread({ organizationId: undefined, permissionMode: "full" });

        expect(await runMode(threadId, OWNER, ORG)).toBe("auto");
        expect(await runMode(threadId, OWNER)).toBe("full");
    });

    it("holds a temporary chat started in an organization by the organization it was started in", async () => {
        await setPolicy({ maxThreadMode: "auto" });

        expect(await runMode(await makeThread({ capOrganizationId: ORG, organizationId: undefined, permissionMode: "full" }))).toBe("auto");
    });

    it("leaves the chats of a person who has left the organization alone, as its other locks do", async () => {
        await setPolicy({ maxThreadMode: "supervised" }, ORG, false);

        expect(await runMode(await makeThread({ permissionMode: "full" }))).toBe("full");
    });

    it("holds a run on a host thread at the ceiling, and gives it no mode where there is none", async () => {
        const threadId = await makeThread({ runner: "host" });

        expect(await runMode(threadId)).toBeNull();

        await setPolicy({ maxThreadMode: "supervised" });

        expect(await runMode(threadId)).toBe("supervised");
        // What the composer and the app proxy read keeps a host thread's mode empty.
        expect(await as(OWNER).query(getEffectivePermissionMode as never, { threadId } as never)).toBeNull();
    });

    it("is the mode the composer shows and the MCP app proxy reads", async () => {
        await setPolicy({ maxThreadMode: "auto" });

        const threadId = await makeThread({ permissionMode: "full" });

        expect(await as(OWNER).query(getEffectivePermissionMode as never, { threadId } as never)).toBe("auto");

        const forApp = await run(async (ctx) => await threadModeForApp(ctx, threadId, OWNER));

        expect(forApp.mode).toBe("auto");
    });

    it("keeps the raw mode where it is only copied on to another thread (a switch)", async () => {
        await setPolicy({ maxThreadMode: "supervised" });

        const threadId = await makeThread({ permissionMode: "full" });
        const thread = await run(async (ctx) => await ctx.db.get("threads", threadId));

        expect(await run(async (ctx) => await modeInheritedFrom(ctx, thread, OWNER))).toBe("full");
    });
});

describe("the ceiling of a run that reads no thread mode", () => {
    const ceilingOf = async (args: Record<string, unknown>) =>
        await run(async (ctx) => await ctx.runQuery(getThreadModeCeilingQuery, { userId: OWNER, ...args }));

    it("is the policy's, for the organization a headless run names", async () => {
        await setPolicy({ maxThreadMode: "supervised" });

        expect(await ceilingOf({ organizationId: ORG })).toBe("supervised");
    });

    it("is none for a personal run, with no policy, or for a person who left", async () => {
        expect(await ceilingOf({ organizationId: ORG })).toBeNull();

        await setPolicy({ maxThreadMode: "supervised" }, OTHER_ORG, false);

        expect(await ceilingOf({ organizationId: OTHER_ORG })).toBeNull();
    });

    it("fails closed on a policy that no longer parses", async () => {
        await setPolicy("not json");

        expect(await ceilingOf({ organizationId: ORG })).toBe("supervised");
    });
});

const refused = { data: { code: "MODE_ABOVE_ORGANIZATION_CEILING" } };

describe("setting a mode above the ceiling", () => {
    const set = async (threadId: string, mode: string, userId = OWNER) =>
        await as(userId).mutation(setThreadPermissionMode as never, { mode, threadId } as never);

    it("is refused with a typed code and a message, and changes nothing", async () => {
        await setPolicy({ maxThreadMode: "auto" });

        const threadId = await makeThread({ permissionMode: "supervised" });

        await expect(set(threadId, "full")).rejects.toMatchObject({
            code: "FORBIDDEN",
            data: { code: "MODE_ABOVE_ORGANIZATION_CEILING" },
            message: expect.stringContaining("at most in auto"),
        });
        expect(await stored(threadId)).toBe("supervised");
    });

    it("allows the ceiling itself and anything below it", async () => {
        await setPolicy({ maxThreadMode: "auto" });

        const threadId = await makeThread();

        await set(threadId, "auto");
        expect(await stored(threadId)).toBe("auto");
        await set(threadId, "supervised");
        expect(await stored(threadId)).toBe("supervised");
    });

    it("refuses auto and full at a supervised ceiling", async () => {
        await setPolicy({ maxThreadMode: "supervised" });

        const threadId = await makeThread();

        await expect(set(threadId, "auto")).rejects.toMatchObject({ data: { code: "MODE_ABOVE_ORGANIZATION_CEILING" } });
        await expect(set(threadId, "full")).rejects.toMatchObject({ data: { code: "MODE_ABOVE_ORGANIZATION_CEILING" } });
        await set(threadId, "supervised");
    });

    it("lowers a stored mode that is above the ceiling to any lower mode, even one still above it (full to auto under supervised)", async () => {
        await setPolicy({ maxThreadMode: "supervised" });

        const threadId = await makeThread({ permissionMode: "full" });

        await set(threadId, "auto");
        expect(await stored(threadId)).toBe("auto");
        // Auto is above the ceiling too, and lowering it further is allowed; raising it again is not.
        await expect(set(threadId, "full")).rejects.toMatchObject({ data: { code: "MODE_ABOVE_ORGANIZATION_CEILING" } });
        await set(threadId, "supervised");
        expect(await stored(threadId)).toBe("supervised");
    });

    it("lowers a stored mode when the policy cannot be read, and refuses to raise one", async () => {
        await setPolicy("not json");

        const threadId = await makeThread({ permissionMode: "full" });

        await set(threadId, "auto");
        expect(await stored(threadId)).toBe("auto");
        await expect(set(threadId, "full")).rejects.toMatchObject(refused);
        await set(threadId, "supervised");
        expect(await stored(threadId)).toBe("supervised");
    });

    it("lets a save that repeats the stored mode through, as the default's does", async () => {
        await setPolicy({ maxThreadMode: "supervised" });

        const threadId = await makeThread({ permissionMode: "full" });

        await set(threadId, "full");
        expect(await stored(threadId)).toBe("full");
    });

    it("judges a chat that names no organization by the session's, and leaves the personal space alone", async () => {
        await setPolicy({ maxThreadMode: "auto" });

        const threadId = await makeThread({ organizationId: undefined });

        await set(threadId, "full");
        expect(await stored(threadId)).toBe("full");

        await set(threadId, "supervised");

        session.organizationId = ORG;

        await expect(set(threadId, "full")).rejects.toMatchObject({ data: { code: "MODE_ABOVE_ORGANIZATION_CEILING" } });
    });
});
