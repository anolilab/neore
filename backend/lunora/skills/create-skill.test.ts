import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi } from "../../test/registered-api";
import schema from "../schema";
import { createInstallRow } from "../plugins/install-steps";
import { LEASE_MS } from "../plugins/logic";
import { createPluginSkill } from "./create-skill";

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

const session = vi.hoisted(() => {
    return { plan: "premium" };
});

const sessionFrom = vi.hoisted(() => async (context: { auth: { userId?: string | null } }) => {
    const { userId } = context.auth;

    return userId ? { activeOrganization: null, email: `${userId}@example.com`, id: userId, isAdmin: false, name: userId, plan: session.plan, userId } : null;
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
        throw new Error(`create-skill.test: ${module}.${name} is not exported`);
    }

    return procedure as never;
};

const OWNER = "owner-a";
const INSTALL = "install-1";
const MARKER = `${INSTALL}:skill:summary`;

const skillInput = {
    description: "Summarise a note",
    instructions: "Summarise the note in one line.",
    name: "Summary",
    slug: "summary",
};

const pluginInput = {
    ...skillInput,
    isPremium: true,
    pluginInstallId: INSTALL,
    pluginMarker: MARKER,
    source: { type: "plugin" as const, version: "1.0.0" },
    userId: OWNER,
};

describe("plugin skills", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(() => {
        harness = lunoraTest(schema as never);
    });

    afterEach(() => {
        harness.close();
    });

    const rowsWithMarker = async () =>
        await harness.run(async (context: any) => {
            const { page } = await context.db.skills.findMany({ where: { pluginMarker: MARKER } });

            return page;
        });

    it("refuses a plugin source through the public create procedure, and stores nothing", async () => {
        await expect(
            harness
                .withIdentity({ userId: OWNER } as never)
                .mutation(procedureAt("skills_functions", "createSkill"), { ...skillInput, source: { type: "plugin", version: "1.0.0" } } as never),
        ).rejects.toMatchObject({ code: "VALIDATION_ERROR", message: expect.stringContaining("args.source") });

        const { page } = await harness.run(async (context: any) => await context.db.skills.findMany({ where: { slug: skillInput.slug, userId: OWNER } }));

        expect(page).toHaveLength(0);
    });

    it("never stores a marker from the public create procedure, even when a caller sends one", async () => {
        const outcome = await harness
            .withIdentity({ userId: OWNER } as never)
            .mutation(procedureAt("skills_functions", "createSkill"), { ...skillInput, pluginMarker: MARKER, source: { type: "editor" } } as never)
            .then(() => "stored without the marker")
            .catch(() => "refused");

        expect(["stored without the marker", "refused"]).toContain(outcome);
        expect(await rowsWithMarker()).toHaveLength(0);
    });

    it("creates the child once, and a second call with the same marker returns the same id and creates nothing", async () => {
        const first = await harness.run(async (context: any) => await context.runMutation(createPluginSkill, pluginInput));
        const second = await harness.run(async (context: any) => await context.runMutation(createPluginSkill, pluginInput));

        expect(second).toBe(first);

        const rows = await rowsWithMarker();

        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ pluginInstallId: INSTALL, pluginMarker: MARKER, source: { type: "plugin", version: "1.0.0" }, userId: OWNER });
    });

    it("creates the skill switched off when asked, and a retry leaves it off", async () => {
        const id = await harness.run(async (context: any) => await context.runMutation(createPluginSkill, { ...pluginInput, enabled: false }));

        await harness.run(async (context: any) => await context.runMutation(createPluginSkill, { ...pluginInput, enabled: false }));

        const row = await harness.run(async (context: any) => await context.db.userSkills.findFirst({ where: { skillId: id } }));

        expect(row.enabled).toBe(false);
    });

    it("refuses a retry of a marker under another install", async () => {
        await harness.run(async (context: any) => await context.runMutation(createPluginSkill, pluginInput));

        await expect(
            harness.run(async (context: any) => await context.runMutation(createPluginSkill, { ...pluginInput, pluginInstallId: "install-2" })),
        ).rejects.toThrow("another install");
    });

    it("completes the bookkeeping rows of a skill whose first create stopped after the skill row", async () => {
        const id = await harness.run(async (context: any) => await context.runMutation(createPluginSkill, pluginInput));

        await harness.run(async (context: any) => {
            const stats = await context.db.skillStats.findFirst({ where: { skillId: id } });
            const enabled = await context.db.userSkills.findFirst({ where: { skillId: id } });

            await context.db.delete("skillStats", stats._id);
            await context.db.delete("userSkills", enabled._id);
        });

        const again = await harness.run(async (context: any) => await context.runMutation(createPluginSkill, pluginInput));
        const rows = await harness.run(async (context: any) => {
            return {
                enabled: await context.db.userSkills.findFirst({ where: { skillId: id } }),
                stats: await context.db.skillStats.findFirst({ where: { skillId: id } }),
            };
        });

        expect(again).toBe(id);
        expect(rows.stats).toBeTruthy();
        expect(rows.enabled).toBeTruthy();
    });

    it("refuses to start a child under a generation the install has moved past, and writes nothing", async () => {
        const install = await harness.run(
            async (context: any) =>
                await context.runMutation(createInstallRow, { contentHash: "a".repeat(64), pluginSlug: "daily-brief", userId: OWNER, version: "1.0.0" }),
        );

        await harness.run(async (context: any) => await context.db.patch("pluginInstalls", install.installId, { generation: install.generation + 1 }));

        await expect(
            harness.run(
                async (context: any) =>
                    await context.runMutation(createPluginSkill, {
                        ...pluginInput,
                        generation: install.generation,
                        pluginInstallId: install.installId,
                        pluginMarker: `${install.installId}:skill:summary`,
                    }),
            ),
        ).rejects.toThrow("STALE_LEASE");

        const { page } = await harness.run(async (context: any) => await context.db.skills.findMany({ where: { userId: OWNER } }));

        expect(page).toHaveLength(0);
    });

    it("creates no skill while the account is being erased, so the erasure sweep leaves nothing behind", async () => {
        await harness.run(async (context: any) => await context.db.insert("accountMoves", { createdAt: Date.now(), kind: "erasing", userId: OWNER }));

        await expect(harness.run(async (context: any) => await context.runMutation(createPluginSkill, pluginInput))).rejects.toThrow("being deleted");
        expect(await rowsWithMarker()).toHaveLength(0);
    });

    it("writes no bookkeeping rows for an existing skill while the account is being erased", async () => {
        await harness.run(async (context: any) => await context.runMutation(createPluginSkill, pluginInput));
        await harness.run(async (context: any) => await context.db.insert("accountMoves", { createdAt: Date.now(), kind: "erasing", userId: OWNER }));

        await expect(harness.run(async (context: any) => await context.runMutation(createPluginSkill, pluginInput))).rejects.toThrow("being deleted");
    });

    describe("the free limit and a set-aside skill", () => {
        const FREE = { ...pluginInput, isPremium: false };
        const markerOf = (install: string, n: number) => `${install}:skill:s${n}`;

        // Five skills of INSTALL (the free limit), the first set aside `setAsideAt` (by default longer than the lease ago).
        const atLimitWithOldSetAside = async (setAsideAt = Date.now() - LEASE_MS - 60_000) => {
            const ids: string[] = [];

            for (let n = 1; n <= 5; n += 1) {
                ids.push(
                    await harness.run(
                        async (context: any) =>
                            await context.runMutation(createPluginSkill, { ...pluginInput, pluginMarker: markerOf(INSTALL, n), slug: `s${n}` }),
                    ),
                );
            }

            await harness.run(async (context: any) => await context.db.patch("skills", ids[0], { pluginSetAsideAt: setAsideAt }));
        };

        afterEach(() => {
            session.plan = "premium";
        });

        it("a plugin create for the install that set the skill aside succeeds, however old the mark", async () => {
            await atLimitWithOldSetAside();

            await expect(
                harness.run(async (context: any) => await context.runMutation(createPluginSkill, { ...FREE, pluginMarker: markerOf(INSTALL, 6), slug: "s6" })),
            ).resolves.toBeTruthy();
        });

        it("an own-skill create is still refused in the same state", async () => {
            await atLimitWithOldSetAside();
            session.plan = "free";

            await expect(
                harness
                    .withIdentity({ userId: OWNER } as never)
                    .mutation(procedureAt("skills_functions", "createSkill"), { ...skillInput, slug: "own", source: { type: "editor" } } as never),
            ).rejects.toThrow("limited to 5 skills");
        });

        it("an own-skill create is refused while an update has just set a skill aside", async () => {
            await atLimitWithOldSetAside(Date.now());
            session.plan = "free";

            await expect(
                harness
                    .withIdentity({ userId: OWNER } as never)
                    .mutation(procedureAt("skills_functions", "createSkill"), { ...skillInput, slug: "own", source: { type: "editor" } } as never),
            ).rejects.toThrow("limited to 5 skills");
        });

        it("a plugin create for a different install is refused in the same state", async () => {
            await atLimitWithOldSetAside();

            await expect(
                harness.run(
                    async (context: any) =>
                        await context.runMutation(createPluginSkill, {
                            ...FREE,
                            pluginInstallId: "install-2",
                            pluginMarker: markerOf("install-2", 1),
                            slug: "t1",
                        }),
                ),
            ).rejects.toThrow("limited to 5 skills");
        });
    });
});
