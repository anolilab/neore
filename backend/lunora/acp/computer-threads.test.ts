/** The chats the sidebar lists for one computer: the owner's, on the computer of each chat's newest session. */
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
const { listComputerThreads } = await import("./computer-threads");

const OWNER = "user-owner";
const STRANGER = "user-stranger";

let harness: ReturnType<typeof lunoraTest>;

const run = async <T>(write: (ctx: any) => Promise<T>): Promise<T> => (await harness.run(write)) as T;

const insertDevice = async (name: string): Promise<string> =>
    await run(async (ctx) => await ctx.db.insert("devices", { createdAt: 0, name, platform: "linux", secret: "s", userId: OWNER }));

const insertSession = async (threadId: string, deviceId: string, createdAt: number, userId = OWNER): Promise<void> => {
    await run(async (ctx) => {
        await ctx.db.insert("acpSessions", {
            agentKey: "claude",
            agentLabel: "Claude Code",
            createdAt,
            deviceId,
            folderId: "f",
            folderLabel: "neore",
            hostSessionId: `${threadId}-${String(createdAt)}`,
            status: "idle",
            threadId,
            updatedAt: createdAt,
            userId,
        });
    });
};

const insertThread = async (title: string, fields: Record<string, unknown> = {}): Promise<string> =>
    await run(async (ctx) => await ctx.db.insert("threads", { model: "m", runner: "host", status: "active", title, updatedAt: 1, userId: OWNER, ...fields }));

const titlesOn = async (deviceId: string, userId = OWNER): Promise<(string | undefined)[]> => {
    const { threads } = (await harness.withIdentity({ userId } as never).query(listComputerThreads as never, { deviceId } as never)) as {
        threads: { title?: string }[];
    };

    return threads.map((thread) => thread.title);
};

describe("listComputerThreads", () => {
    beforeEach(() => {
        harness = lunoraTest(schema as never);
    });

    afterEach(() => {
        harness.close();
    });

    it("lists a computer's chats by activity, once each, and leaves out trashed ones and chats that moved back to the cloud", async () => {
        const laptop = await insertDevice("Laptop");
        const older = await insertThread("Older", { lastReplyAt: 10 });
        const newer = await insertThread("Newer", { lastReplyAt: 20 });
        const trashed = await insertThread("Trashed", { deleted: true });
        const cloud = await insertThread("Cloud now", { runner: undefined });

        await insertSession(older, laptop, 1);
        await insertSession(older, laptop, 2);

        for (const threadId of [newer, trashed, cloud]) {
            await insertSession(threadId, laptop, 3);
        }

        expect(await titlesOn(laptop)).toEqual(["Newer", "Older"]);
    });

    it("lists a chat that moved to another computer there only", async () => {
        const laptop = await insertDevice("Laptop");
        const server = await insertDevice("Server");
        const moved = await insertThread("Moved");

        await insertSession(moved, laptop, 1);
        await insertSession(moved, server, 2);

        expect(await titlesOn(laptop)).toEqual([]);
        expect(await titlesOn(server)).toEqual(["Moved"]);
    });

    it("answers a stranger who names the computer with nothing, and shows a locked chat as its stub", async () => {
        const laptop = await insertDevice("Laptop");
        const locked = await insertThread("Salary review", { lockedAt: 5 });

        await insertSession(locked, laptop, 1);

        expect(await titlesOn(laptop, STRANGER)).toEqual([]);

        const titles = await titlesOn(laptop);

        expect(titles).toHaveLength(1);
        expect(titles[0]).not.toBe("Salary review");
    });
});
