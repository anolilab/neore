/**
 * The public group-chat procedures take no plugin marker or install id: one a client sends is refused or dropped, and the row it
 * makes (or edits) carries neither, so a person cannot make a group chat that a plugin sweep, update or uninstall would treat
 * as its own. Each call goes through the registered procedure. A control call without the fields proves the call is valid.
 */
import { MODEL_LOOKUP, isSelectableTextModel } from "@neore/ai/models";
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi } from "../../../test/registered-api";
import { schemaWithShardedTables } from "../../lib/test-schema";

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

const sessionFrom = vi.hoisted(() => async (context: { auth: { userId?: string | null } }) => {
    const { userId } = context.auth;

    return userId ? { activeOrganization: null, email: `${userId}@example.com`, id: userId, isAdmin: false, name: userId, plan: "premium", userId } : null;
});

vi.mock("../../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
        getSessionUserWithAnonymous: sessionFrom,
    };
});

vi.mock("../../lib/rate-limiter", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../../lib/rate-limiter")>()),
        rateLimitGuard: async () => undefined,
    };
});

// The route table is `.global()` (D1), which the harness cannot store; routing is not under test.
vi.mock("../../lib/shard-routes", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../../lib/shard-routes")>()),
        deleteShardRoute: async () => undefined,
        setShardRoute: async () => undefined,
    };
});

const MODULES = {
    chat_group_functions: async () => await import("./functions"),
    skills_functions: async () => await import("../../skills/functions"),
} as const;

beforeAll(async () => {
    for (const [module, load] of Object.entries(MODULES)) {
        const exports = await load();

        for (const [name, value] of Object.entries(exports)) {
            registry.set(`${module}:${name}`, value);
        }
    }
}, 60_000);

const procedureAt = (module: keyof typeof MODULES, name: string): never => {
    const procedure = registry.get(`${module}:${name}`);

    if (!procedure) {
        throw new Error(`public-marker.test: ${module}.${name} is not exported`);
    }

    return procedure as never;
};

const firstTextModel = (): string => {
    for (const definition of MODEL_LOOKUP.values()) {
        if (isSelectableTextModel(definition)) {
            return definition.id;
        }
    }

    throw new Error("public-marker.test: the registry has no selectable text model");
};

const MODEL = firstTextModel();
const OWNER = "user-owner";
const PLANTED = { pluginInstallId: "install-x", pluginMarker: "install-x:group:panel" };

describe("public group-chat procedures take no plugin marker", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(() => {
        harness = lunoraTest(schemaWithShardedTables(["skills", "skillStats", "skillFiles"]) as never);
    });

    afterEach(() => {
        harness.close();
    });

    const as = () => harness.withIdentity({ userId: OWNER } as never);
    const threads = async (): Promise<any[]> => await harness.run(async (context: any) => await context.db.query("threads").collect());
    const createSkill = async (slug: string): Promise<string> =>
        (await as().mutation(procedureAt("skills_functions", "createSkill"), {
            description: `${slug} skill`,
            instructions: `Be ${slug}.`,
            name: slug,
            slug,
            source: { type: "editor" },
        } as never)) as string;
    const isUnmarked = (row: { pluginInstallId?: string; pluginMarker?: string }): boolean =>
        (row.pluginMarker === undefined || row.pluginMarker === "") && (row.pluginInstallId === undefined || row.pluginInstallId === "");

    it("createGroupChat: the same valid call works, and with a marker it stores none", async () => {
        const skillIds = [await createSkill("alpha"), await createSkill("beta")];
        const args = { mode: "round-robin", model: MODEL, skillIds, title: "Panel" };

        await as().mutation(procedureAt("chat_group_functions", "createGroupChat"), args as never);
        expect(await threads()).toHaveLength(1);

        // Refused or dropped: either way no row carries the marker.
        await as()
            .mutation(procedureAt("chat_group_functions", "createGroupChat"), { ...args, ...PLANTED } as never)
            .catch(() => undefined);

        const created = await threads();

        expect(created.length).toBeGreaterThanOrEqual(1);
        expect(created.every((row) => isUnmarked(row))).toBe(true);
    });

    it("updateGroupChat: a marker sent with an update never lands on the group", async () => {
        const skillIds = [await createSkill("alpha"), await createSkill("beta")];
        const { threadId } = (await as().mutation(procedureAt("chat_group_functions", "createGroupChat"), {
            mode: "round-robin",
            model: MODEL,
            skillIds,
            title: "Panel",
        } as never)) as { threadId: string };

        // The same update without the fields is valid.
        await as().mutation(procedureAt("chat_group_functions", "updateGroupChat"), { mode: "round-robin", skillIds, threadId } as never);

        await as()
            .mutation(procedureAt("chat_group_functions", "updateGroupChat"), { mode: "round-robin", skillIds, threadId, ...PLANTED } as never)
            .catch(() => undefined);

        const rows = await threads();

        expect(rows.every((row) => isUnmarked(row))).toBe(true);
    });

    it("createGroupChatFromTemplate: a marker sent with a template never lands on the group", async () => {
        const args = { model: MODEL, templateId: "code-review-panel" };

        // The same call without the fields is valid.
        await as().mutation(procedureAt("chat_group_functions", "createGroupChatFromTemplate"), args as never);
        expect(await threads()).toHaveLength(1);

        await as()
            .mutation(procedureAt("chat_group_functions", "createGroupChatFromTemplate"), { ...args, ...PLANTED } as never)
            .catch(() => undefined);

        const rows = await threads();

        expect(rows.every((row) => isUnmarked(row))).toBe(true);
    });
});
