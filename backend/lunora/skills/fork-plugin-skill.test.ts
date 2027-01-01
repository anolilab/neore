/**
 * Forking is for marketplace skills, which are public. A plugin skill is private (its install never makes it public), so a
 * fork of one is refused, whoever asks. The refusal is the procedure's own, through the registered path.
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
    skills_marketplace: async () => await import("./marketplace"),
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
        throw new Error(`fork-plugin-skill.test: ${module}.${name} is not exported`);
    }

    return procedure as never;
};

const OWNER = "owner-a";
const OTHER = "owner-b";

describe("forking a plugin skill", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(() => {
        harness = lunoraTest(schema as never);
    });

    afterEach(() => {
        harness.close();
    });

    it("refuses a fork of a private plugin skill, even by its owner", async () => {
        const skillId = await harness.run(
            async (context: any) =>
                await context.runMutation(createPluginSkill, {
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
                }),
        );

        await expect(
            harness.withIdentity({ userId: OWNER } as never).mutation(procedureAt("skills_marketplace", "forkSkill"), { skillId } as never),
        ).rejects.toThrow("not found in marketplace");

        await expect(
            harness.withIdentity({ userId: OTHER } as never).mutation(procedureAt("skills_marketplace", "forkSkill"), { skillId } as never),
        ).rejects.toThrow("not found in marketplace");
    });

    it("keeps saying a fork holds another person's words, and not for a fork of the caller's own skill", async () => {
        const publicSkill = async (userId: string, slug: string) =>
            (await harness.run(
                async (context: any) =>
                    await context.db.insert("skills", {
                        description: "d",
                        instructions: "Do it.",
                        name: slug,
                        slug,
                        source: { type: "editor" },
                        userId,
                        visibility: "public",
                    }),
            )) as string;
        const fork = async (skillId: string) => {
            const { forkedSkillId } = (await harness
                .withIdentity({ userId: OWNER } as never)
                .mutation(procedureAt("skills_marketplace", "forkSkill"), { skillId } as never)) as { forkedSkillId: string };

            return (await harness.run(async (context: any) => await context.db.skills.findFirst({ where: { _id: forkedSkillId } }))) as {
                othersWroteAt?: number;
            };
        };

        await expect(fork(await publicSkill(OWNER, "mine"))).resolves.not.toHaveProperty("othersWroteAt");
        await expect(fork(await publicSkill(OTHER, "theirs"))).resolves.toMatchObject({ othersWroteAt: expect.any(Number) });

        // The caller's own plugin skill, made public: its publisher wrote it.
        const plugin = await publicSkill(OWNER, "plugin");

        await harness.run(async (context: any) => await context.db.patch("skills", plugin, { source: { type: "plugin", version: "1.0.0" } }));
        await expect(fork(plugin)).resolves.toMatchObject({ othersWroteAt: expect.any(Number) });

        // The caller's own skill imported from a file or a repository: a run reads it as another's (`skillHoldsOthersText`), and the
        // fork's `official` source would not say so.
        for (const source of [
            { filename: "skill.md", type: "upload", uploadedAt: 1 },
            { repoUrl: "https://github.com/acme/skills", type: "github" },
        ]) {
            const imported = await publicSkill(OWNER, source.type);

            await harness.run(async (context: any) => await context.db.patch("skills", imported, { source }));
            await expect(fork(imported)).resolves.toMatchObject({ othersWroteAt: expect.any(Number) });
        }
    });
});
