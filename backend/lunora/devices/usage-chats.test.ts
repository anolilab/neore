/** Whose chats the sessions on the Diagnostics page are: the owner's alone, and a locked one without its title. */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

const { default: schema } = await import("../schema");
const { listUsageChats } = await import("./usage-chats");

const OWNER = "user-owner";
const STRANGER = "user-stranger";

let harness: ReturnType<typeof lunoraTest>;

const run = async <T>(write: (ctx: any) => Promise<T>): Promise<T> => (await harness.run(write)) as T;

const insertDevice = async (name: string): Promise<string> =>
    await run(async (ctx) => await ctx.db.insert("devices", { createdAt: 0, name, platform: "linux", secret: "s", userId: OWNER }));

const insertSession = async (threadId: string, deviceId: string, hostSessionId: string, userId = OWNER): Promise<void> => {
    await run(async (ctx) => {
        await ctx.db.insert("acpSessions", {
            agentKey: "claude",
            agentLabel: "Claude Code",
            createdAt: 1,
            deviceId,
            folderId: "f",
            folderLabel: "neore",
            hostSessionId,
            status: "idle",
            threadId,
            updatedAt: 1,
            userId,
        });
    });
};

const insertThread = async (title: string, fields: Record<string, unknown> = {}): Promise<string> =>
    await run(async (ctx) => await ctx.db.insert("threads", { model: "m", runner: "host", status: "active", title, updatedAt: 1, userId: OWNER, ...fields }));

const chatsOf = async (deviceId: string, sessionIds: string[], userId = OWNER): Promise<unknown> =>
    await harness.withIdentity({ userId } as never).query(listUsageChats as never, { deviceId, sessionIds } as never);

describe("listUsageChats", () => {
    beforeEach(() => {
        harness = lunoraTest(schema as never);
    });

    afterEach(() => {
        harness.close();
    });

    it("names the chat of each session, a locked one without its title, and leaves out what is gone", async () => {
        const laptop = await insertDevice("laptop");
        const open = await insertThread("Fix the checkout");
        const locked = await insertThread("My diagnosis", { lockedAt: 1 });
        const trashed = await insertThread("Old", { deleted: true });

        await insertSession(open, laptop, "s-open");
        await insertSession(locked, laptop, "s-locked");
        await insertSession(trashed, laptop, "s-trashed");

        const chats = await chatsOf(laptop, ["s-open", "s-locked", "s-trashed", "s-unknown", "s-open"]);

        expect(chats).toStrictEqual([
            { agentLabel: "Claude Code", sessionId: "s-open", threadId: open, title: "Fix the checkout" },
            { agentLabel: "Claude Code", isLocked: true, sessionId: "s-locked", threadId: locked },
        ]);
    });

    it("tells another person nothing, and nothing of another computer", async () => {
        const laptop = await insertDevice("laptop");
        const studio = await insertDevice("studio");
        const thread = await insertThread("Fix the checkout");

        await insertSession(thread, laptop, "s-open");

        await expect(chatsOf(laptop, ["s-open"], STRANGER)).resolves.toStrictEqual([]);
        await expect(chatsOf(studio, ["s-open"])).resolves.toStrictEqual([]);
    });

    it("takes a page's worth of sessions and no more", async () => {
        const laptop = await insertDevice("laptop");
        const many = Array.from({ length: 51 }, (_, index) => `s-${String(index)}`);

        await expect(chatsOf(laptop, many)).rejects.toThrow("sessionIds");
        await expect(chatsOf(laptop, many.slice(1))).resolves.toStrictEqual([]);
    });
});
