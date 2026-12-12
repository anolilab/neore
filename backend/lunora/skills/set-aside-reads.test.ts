/**
 * A skill a plugin update set aside carries `pluginSetAsideAt` and `pluginSetAsideSlug`. Reading it through the skill procedures
 * works for its owner, and another reader does not see the install or the set-aside fields.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi } from "../../test/registered-api";
import schema from "../schema";
import { createPluginSkill } from "./create-skill";

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

const sessionFrom = vi.hoisted(() => async (context: { auth: { userId?: string | null } }) => {
    const { userId } = context.auth;

    return userId ? { activeOrganization: null, email: `${userId}@example.com`, id: userId, isAdmin: false, name: userId, plan: "premium", userId } : null;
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
    return {
        ...(await importOriginal<typeof import("../lib/rate-limiter")>()),
        rateLimitGuard: async () => undefined,
    };
});

const MODULES = {
    skills_create_skill: async () => await import("./create-skill"),
    skills_functions: async () => await import("./functions"),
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
        throw new Error(`set-aside-reads.test: ${module}.${name} is not exported`);
    }

    return procedure as never;
};

const OWNER = "owner-a";
const OTHER = "owner-b";

describe("reading a set-aside skill", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(() => {
        harness = lunoraTest(schema as never);
    });

    afterEach(() => {
        harness.close();
    });

    const seed = async (visibility: "private" | "public") =>
        await harness.run(async (context: any) => {
            const skillId = await context.runMutation(createPluginSkill, {
                description: "Analyst",
                instructions: "Analyse.",
                isPremium: true,
                name: "Analyst",
                plan: "premium",
                pluginInstallId: "install-1",
                pluginMarker: "install-1:skill:analyst",
                slug: "analyst",
                source: { type: "plugin" as const, version: "1.0.0" },
                userId: OWNER,
            });

            await context.db.patch("skills", skillId, { pluginSetAsideAt: 1234, pluginSetAsideSlug: "analyst-old", visibility });

            return skillId;
        });

    it("lists and gets a skill with both fields set, for its owner", async () => {
        const skillId = await seed("private");
        const listed = await harness.run(
            async (context: any) => await context.runQuery(procedureAt("skills_functions", "getSkillsByUserInternal"), { userId: OWNER }),
        );
        const got = await harness.withIdentity({ userId: OWNER } as never).query(procedureAt("skills_functions", "getSkill"), { skillId } as never);

        expect(listed.rows[0]).toMatchObject({ pluginSetAsideAt: 1234, pluginSetAsideSlug: "analyst-old" });
        expect(got).toMatchObject({ isOwner: true, pluginSetAsideAt: 1234, pluginSetAsideSlug: "analyst-old" });
    });

    it("does not show the set-aside fields to another reader of a public skill", async () => {
        const skillId = await seed("public");
        const got = await harness.withIdentity({ userId: OTHER } as never).query(procedureAt("skills_functions", "getSkill"), { skillId } as never);

        expect(got).toMatchObject({ isOwner: false });
        expect(got).not.toHaveProperty("pluginSetAsideAt");
        expect(got).not.toHaveProperty("pluginSetAsideSlug");
        expect(got).not.toHaveProperty("pluginInstallId");
    });

    it("leaves the plugin fields out of another person's skill in the list, and keeps them on the owner's", async () => {
        const skillId = await seed("public");

        await harness.run(async (context: any) => {
            await context.db.insert("userSkills", { enabled: true, skillId, userId: OTHER });
        });

        const listOf = async (userId: string) =>
            (await harness.withIdentity({ userId } as never).action(procedureAt("skills_functions", "getSkills"), { fresh: true } as never)) as Record<
                string,
                unknown
            >[];
        const own = await listOf(OWNER);
        const installed = await listOf(OTHER);

        expect(own[0]).toMatchObject({ pluginInstallId: "install-1", pluginMarker: "install-1:skill:analyst", pluginSetAsideAt: 1234 });
        expect(installed[0]).toMatchObject({ isInstalled: true });
        expect(installed[0]).not.toHaveProperty("pluginInstallId");
        expect(installed[0]).not.toHaveProperty("pluginMarker");
        expect(installed[0]).not.toHaveProperty("pluginSetAsideAt");
        expect(installed[0]).not.toHaveProperty("pluginSetAsideSlug");
    });
});
