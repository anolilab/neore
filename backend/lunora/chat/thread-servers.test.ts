/**
 * The servers an owner turns off for one chat: who may write the list, its cap, what a viewer reads of it, and the run's read of it.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { threadForViewer } from "../agent/threads";
import schema from "../schema";
import { MAX_THREAD_OFF_SERVERS, THREAD_OFF_FULL, threadOffEntry, threadOffFilter } from "./lib/thread-server-off";
import { getRunOffServers, setThreadServerOff } from "./thread-servers";

const OWNER = "user-owner";
const COLLABORATOR = "user-collaborator";
const NOT_FOUND = /Thread not found/u;
const IMPERSONATING = /while impersonating/u;

const { guard, impersonation, sessionFrom } = vi.hoisted(() => {
    // Set while a test acts as an admin impersonating the signed-in user.
    const state = { by: undefined as string | undefined };

    return {
        guard: vi.fn(async (_context: unknown) => {}),
        impersonation: state,
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: null, id: context.auth.userId, impersonatedBy: state.by, userId: context.auth.userId } : null,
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
    return { ...(await importOriginal<typeof import("../lib/rate-limiter")>()), rateLimitGuard: guard };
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
let threadId: string;

const as = (userId: string) => harness.withIdentity({ userId });
const read = async (id = threadId): Promise<any> => await harness.run(async (context: any) => await context.db.get("threads", id));
const listed = async (): Promise<string[] | undefined> => {
    const row = await read();

    return row.disabledConnectors;
};
const turn = async (name: string, off: boolean, kind: "connector" | "server" = "server", userId = OWNER) =>
    await as(userId).mutation(setThreadServerOff as never, { kind, name, off, threadId } as never);

beforeEach(async () => {
    guard.mockClear();
    harness = lunoraTest(schema as never);
    threadId = await harness.run(
        async (context: any) => await context.db.insert("threads", { status: "active", title: "A chat", updatedAt: 111, userId: OWNER }),
    );
});

afterEach(() => {
    impersonation.by = undefined;
    harness.close();
});

describe("setThreadServerOff", () => {
    it("turns a saved server and a connected app off by their own entries, and back on", async () => {
        await turn("Docs", true);
        await turn("gmail", true, "connector");

        expect(await listed()).toStrictEqual(["server:Docs", "connector:gmail"]);

        await turn("Docs", false);

        expect(await listed()).toStrictEqual(["connector:gmail"]);
    });

    it("removes the column once the last entry is back on, and writes nothing for a repeat", async () => {
        await turn("Docs", true);
        await turn("Docs", true);

        expect(await listed()).toStrictEqual(["server:Docs"]);

        await turn("Docs", false);
        await turn("Docs", false);

        expect(await listed()).toBeUndefined();
    });

    it("leaves the chat's updatedAt alone: it is a setting, not activity", async () => {
        await turn("Docs", true);

        const row = await read();

        expect(row.updatedAt).toBe(111);
    });

    it("keeps a server and an app of the same name apart", async () => {
        await turn("gmail", true, "server");
        await turn("gmail", false, "connector");

        expect(await listed()).toStrictEqual(["server:gmail"]);
    });

    it("refuses a chat that is not the caller's, even to someone holding admin access to it, and changes nothing", async () => {
        await harness.run(async (context: any) => {
            await context.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, permission: "admin", threadId, userId: COLLABORATOR });
        });

        await expect(turn("Docs", true, "server", COLLABORATOR)).rejects.toThrow(NOT_FOUND);

        expect(await listed()).toBeUndefined();
    });

    it("refuses an impersonating admin", async () => {
        impersonation.by = "admin-1";

        await expect(turn("Docs", true)).rejects.toThrow(IMPERSONATING);
        expect(await listed()).toBeUndefined();
    });

    it("is charged once to the chat update limit", async () => {
        await turn("Docs", true);

        expect(guard.mock.calls.filter(([context]) => (context as { rateLimitKey?: string }).rateLimitKey === "chat/update")).toHaveLength(1);
    });

    it("refuses an empty name", async () => {
        await expect(turn(" ".repeat(3), true)).rejects.toThrow("Name the server to turn off");
    });

    it("refuses an entry past the cap with a typed code, and still turns one back on", async () => {
        await harness.run(async (context: any) => {
            await context.db.patch("threads", threadId, {
                disabledConnectors: Array.from({ length: MAX_THREAD_OFF_SERVERS }, (_, index) => `server:server-${String(index)}`),
            });
        });

        await expect(turn("one-more", true)).rejects.toMatchObject({ data: { code: THREAD_OFF_FULL } });

        await turn("server-0", false);
        await turn("one-more", true);

        expect(await listed()).toHaveLength(MAX_THREAD_OFF_SERVERS);
    });
});

describe("what a reader and a run see", () => {
    it("shows the list to the owner and to nobody else", async () => {
        await turn("Docs", true);

        const row = await read();

        expect(threadForViewer(row, OWNER).disabledConnectors).toStrictEqual(["server:Docs"]);
        expect("disabledConnectors" in threadForViewer(row, COLLABORATOR)).toBe(false);
        expect("disabledConnectors" in threadForViewer(row, undefined)).toBe(false);
    });

    it("answers a run in the chat with the entries, whoever runs it, and with none for a chat with nothing off", async () => {
        const runReads = async () => await harness.run(async (context: any) => await context.runQuery(getRunOffServers as never, { threadId } as never));

        expect(await runReads()).toStrictEqual([]);

        await turn("Docs", true);

        expect(await runReads()).toStrictEqual(["server:Docs"]);
    });

    it("fails for a chat it cannot read, so a run offers no external server", async () => {
        await expect(harness.run(async (context: any) => await context.runQuery(getRunOffServers as never, { threadId: "missing" } as never))).rejects.toThrow(
            "The chat of a run could not be read.",
        );
    });
});

describe("the entries", () => {
    it("builds one from a kind and a name, trimmed, and none from an empty or overlong name", () => {
        expect(threadOffEntry("server", "  Docs ")).toBe("server:Docs");
        expect(threadOffEntry("connector", "gmail")).toBe("connector:gmail");
        expect(threadOffEntry("server", "  ")).toBeNull();
        expect(threadOffEntry("server", "x".repeat(201))).toBeNull();
    });

    it("filters a connected app by its slug and a saved server by its name", () => {
        const filter = threadOffFilter(["connector:gmail", "server:Docs"]);

        expect(filter.keepsConnector("gmail")).toBe(false);
        expect(filter.keepsConnector("slack")).toBe(true);
        expect(filter.keepsServer({ name: "Docs" })).toBe(false);
        expect(filter.keepsServer({ name: "Mail" })).toBe(true);
        expect(filter.keepsServer({ name: "  Docs " })).toBe(false);
        expect(filter.keepsServer({ connectorSlug: "gmail", name: "Docs" })).toBe(false);
        expect(filter.keepsServer({ connectorSlug: "slack", name: "Docs" })).toBe(true);
        expect(threadOffFilter(undefined).narrows).toBe(false);
        expect(threadOffFilter([]).narrows).toBe(false);
    });
});
