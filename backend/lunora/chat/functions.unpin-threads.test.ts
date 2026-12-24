import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

const { impersonation, sessionFrom } = vi.hoisted(() => {
    // Set while a test acts as an admin impersonating the signed-in user.
    const state = { by: undefined as string | undefined };

    return {
        impersonation: state,
        sessionFrom: async (context: { auth: { userId?: string | null } }) => {
            const { userId } = context.auth;

            return userId
                ? { activeOrganization: null, email: `${userId}@example.com`, id: userId, impersonatedBy: state.by, isAdmin: false, name: userId, userId }
                : null;
        },
    };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
        getSessionUserWithAnonymous: sessionFrom,
    };
});

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/rate-limiter")>()), rateLimitGuard: async () => {} };
});

const { default: schema } = await import("../schema");
const chat = await import("./functions");

const OWNER = "user-owner";

let harness: ReturnType<typeof lunoraTest>;

const insert = async (userId: string): Promise<string> =>
    (await harness.run(async (ctx: any) => await ctx.db.insert("threads", { pinnedAt: 1, status: "active", title: "Pinned", userId }))) as string;
const row = async (id: string) => await harness.run(async (ctx: any) => await ctx.db.get("threads", id));

beforeAll(async () => {
    registerModule(registry, "chat_functions", chat);
    registerModule(registry, "agent_threads", await import("../agent/threads"));
}, 60_000);

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    impersonation.by = undefined;
});

describe("unpinThreads", () => {
    it("unpins the owner's chats and reports another person's, which stays pinned", async () => {
        const first = await insert(OWNER);
        const second = await insert(OWNER);
        const foreign = await insert("user-other");

        const result = await harness
            .withIdentity({ userId: OWNER } as never)
            .mutation(chat.unpinThreads as never, { threadIds: [first, foreign, second] } as never);

        expect(result).toStrictEqual({ failedThreadIds: [foreign] });
        await expect(row(first)).resolves.not.toHaveProperty("pinnedAt", 1);
        await expect(row(second)).resolves.not.toHaveProperty("pinnedAt", 1);
        await expect(row(foreign)).resolves.toHaveProperty("pinnedAt", 1);
    });
});
