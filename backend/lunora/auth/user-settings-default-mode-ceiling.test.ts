/**
 * The default permission mode of new chats against an organization's `maxThreadMode`: a default above the ceiling is refused with a
 * typed code and stored nothing, one at or below it is saved, a save that repeats the stored value never trips on it, and a
 * policy that cannot be read allows only the lowest mode.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import schema from "../schema";
import { updateUserSettings } from "./functions";

const OWNER = "user-owner";
const ORG = "org-1";
const DAY_MS = 86_400_000;

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

const state = vi.hoisted(() => {
    return { organizationId: null as string | null };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    const sessionFrom = async (context: { auth: { userId?: string | null } }) =>
        context.auth.userId
            ? {
                  activeOrganization: state.organizationId ? { id: state.organizationId, role: "member" } : null,
                  id: context.auth.userId,
                  impersonatedBy: undefined,
                  userId: context.auth.userId,
              }
            : null;

    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

let harness: ReturnType<typeof lunoraTest>;

beforeAll(async () => {
    registerModule(registry, "auth_functions", await import("./functions"));
}, 30_000);

beforeEach(() => {
    harness = lunoraTest(schema as never);
    state.organizationId = ORG;
});

afterEach(() => {
    harness.close();
});

const setPolicy = async (document: string | object): Promise<void> => {
    await harness.run(async (ctx: any) => {
        await ctx.db.insert("organizationPolicies", {
            document: typeof document === "string" ? document : JSON.stringify({ schemaVersion: 1, ...document }),
            organizationId: ORG,
            revision: 1,
            schemaVersion: 1,
            updatedAt: 1,
        });
        await ctx.db.insert("member", { createdAt: 0, organizationId: ORG, role: "member", userId: OWNER });
    });
};

const save = async (defaultPermissionMode: string): Promise<void> => {
    const sessionId = await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("session", {
                createdAt: 1,
                expiresAt: Date.now() + DAY_MS,
                token: `token-${defaultPermissionMode}`,
                updatedAt: 1,
                userId: OWNER,
            }),
    );

    await harness.withIdentity({ sessionId, userId: OWNER }).mutation(updateUserSettings as never, { defaultPermissionMode } as never);
};

const storedDefault = async (): Promise<string | undefined> =>
    await harness.run(async (ctx: any) => {
        const row = await ctx.db
            .query("userSettings")
            .withIndex("by_userId", (q: any) => q.eq("userId", OWNER))
            .unique();

        return row?.defaultPermissionMode;
    });

const refused = { data: { code: "MODE_ABOVE_ORGANIZATION_CEILING" } };

describe("the default mode of new chats under an organization's ceiling", () => {
    it("refuses a default above the ceiling and stores nothing", async () => {
        await setPolicy({ maxThreadMode: "auto" });

        await expect(save("full")).rejects.toMatchObject(refused);
        expect(await storedDefault()).toBeUndefined();
    });

    it("saves the ceiling itself and anything below it", async () => {
        await setPolicy({ maxThreadMode: "auto" });

        await save("auto");
        expect(await storedDefault()).toBe("auto");
        await save("supervised");
        expect(await storedDefault()).toBe("supervised");
    });

    it("refuses auto and full at a supervised ceiling", async () => {
        await setPolicy({ maxThreadMode: "supervised" });

        await expect(save("auto")).rejects.toMatchObject(refused);
        await expect(save("full")).rejects.toMatchObject(refused);
        await save("supervised");
        expect(await storedDefault()).toBe("supervised");
    });

    it("lets a save that repeats an already stored value through, so an old default never blocks another save", async () => {
        await save("full");
        await setPolicy({ maxThreadMode: "supervised" });
        await save("full");

        expect(await storedDefault()).toBe("full");
    });

    it("lowers a stored default that is above the ceiling to any lower mode (full to auto under a supervised ceiling), and not back up", async () => {
        await save("full");
        await setPolicy({ maxThreadMode: "supervised" });

        await save("auto");
        expect(await storedDefault()).toBe("auto");
        await expect(save("full")).rejects.toMatchObject(refused);
        await save("supervised");
        expect(await storedDefault()).toBe("supervised");
    });

    it("lowers a stored default when the policy cannot be read", async () => {
        await save("full");
        await setPolicy("{ not a policy");

        await save("auto");
        expect(await storedDefault()).toBe("auto");
        await expect(save("full")).rejects.toMatchObject(refused);
    });

    it("fails closed: a policy that no longer parses allows only supervised", async () => {
        await setPolicy("{ not a policy");

        await expect(save("auto")).rejects.toMatchObject(refused);
        await save("supervised");
        expect(await storedDefault()).toBe("supervised");
    });

    it("leaves the personal space, and an organization with no ceiling, alone", async () => {
        await setPolicy({ permissionCap: "auto" });
        await save("full");
        expect(await storedDefault()).toBe("full");

        state.organizationId = null;
        await save("auto");
        expect(await storedDefault()).toBe("auto");
    });
});
