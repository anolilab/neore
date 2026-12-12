/**
 * Exporting an installed plugin through the action path: the file it writes carries each skill under the key the install
 * gave it, so the exported file can be installed again and its children keep the same entry keys.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi } from "../../test/registered-api";
import { internalQuery } from "../_generated/server";
import { schemaWithShardedTables } from "../lib/test-schema";
import { buildBundleMarkdown, parseBundleMarkdown } from "../skills/bundle-format";
import { withPluginHeader } from "./export";
import { bodyHash, confirmationHash } from "./logic";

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
    lib_claim_once: async () => await import("../lib/claim-once"),
    plugins_export: async () => await import("./export"),
    plugins_export_action: async () => await import("./export-action"),
    plugins_install_action: async () => await import("./install-action"),
    plugins_install_steps: async () => await import("./install-steps"),
    skills_bundle: async () => await import("../skills/bundle"),
    skills_create_skill: async () => await import("../skills/create-skill"),
    skills_functions: async () => await import("../skills/functions"),
} as const;

beforeAll(async () => {
    for (const [module, load] of Object.entries(MODULES)) {
        const exports = await load();

        for (const [name, value] of Object.entries(exports)) {
            registry.set(`${module}:${name}`, value);
        }
    }
}, 60_000);

/** A skill edit the wrapped plugin lookup makes before it answers: a write that lands between the export's two reads. */
const between = vi.hoisted(() => {
    return { edit: undefined as (() => Promise<void>) | undefined };
});

const procedureAt = (module: keyof typeof MODULES, name: string): never => {
    const procedure = registry.get(`${module}:${name}`);

    if (!procedure) {
        throw new Error(`export-keys.test: ${module}.${name} is not exported`);
    }

    return procedure as never;
};

const PLAIN_HEADER_RE = /^bundle: 1$/m;
const OWNER = "owner-a";
const SLUG = "daily-brief";

const skill = (slug: string) => {
    return { description: `${slug} skill`, instructions: `Be the ${slug}.`, name: slug, slug };
};

/** A plugin file with one skill per slug, each under its own key. */
const fileOf = async (slugs: string[]) => {
    const body = buildBundleMarkdown({
        description: "",
        items: slugs.map((slug) => {
            return { key: slug, kind: "skill" as const, skill: skill(slug) };
        }),
        name: "Daily brief",
    });
    const contentHash = await bodyHash(body);

    return {
        bodyHash: contentHash,
        contentHash: await confirmationHash(contentHash, SLUG, "1.0.0"),
        markdown: withPluginHeader(body, { contentHash, slug: SLUG, version: "1.0.0" }),
    };
};

describe("exporting an installed plugin", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(async () => {
        harness = lunoraTest(schemaWithShardedTables(["skills", "skillStats", "userSkills", "skillHistory"]) as never);

        const file = await fileOf(["analyst", "critic"]);

        await harness.withIdentity({ userId: OWNER } as never).action(procedureAt("plugins_install_action", "installPlugin"), {
            contentHash: file.contentHash,
            markdown: file.markdown,
        } as never);
    });

    afterEach(() => {
        harness.close();
    });

    it("exports a plain bundle when a skill's custom model would be left out of the file", async () => {
        const body = buildBundleMarkdown({
            description: "",
            items: [{ key: "tuned", kind: "skill" as const, skill: { ...skill("tuned"), config: { preferredModel: "custom:my-endpoint" } } }],
            name: "Tuned",
        });
        const contentHash = await bodyHash(body);
        const markdown = withPluginHeader(body, { contentHash, slug: "tuned-plugin", version: "1.0.0" });

        await harness.withIdentity({ userId: OWNER } as never).action(procedureAt("plugins_install_action", "installPlugin"), {
            contentHash: await confirmationHash(contentHash, "tuned-plugin", "1.0.0"),
            markdown,
        } as never);

        const skillIds = await harness.run(async (context: any) => {
            const { page } = await context.db.skills.findMany({ where: { slug: "tuned", userId: OWNER } });

            return page.map((row: { _id: string; config?: { preferredModel?: string } }) => {
                expect(row.config?.preferredModel).toBe("custom:my-endpoint");

                return row._id;
            });
        });

        expect(skillIds).toHaveLength(1);

        const exported = (await harness.withIdentity({ userId: OWNER } as never).action(procedureAt("plugins_export_action", "exportPlugin"), {
            groupChatIds: [],
            name: "Tuned",
            skillIds,
            triggerIds: [],
        } as never)) as { markdown: string };

        expect(exported.markdown).not.toContain("plugin: tuned-plugin");
    });

    it("refuses a file whose content changed between the read of the content and the read of the plugin's version", async () => {
        const original = registry.get("plugins_export:pluginForSelection");
        const { v } = await import("lunorash/server");
        const wrapper = internalQuery
            .input({ groupChatIds: v.array(v.string()), skillIds: v.array(v.string()), triggerIds: v.array(v.string()), userId: v.string() })
            .output(v.any())
            .query(async ({ args, ctx }) => {
                const answer = await ctx.runQuery(original as never, args as never);

                await between.edit?.();

                return answer;
            });
        const skillIds = await harness.run(async (context: any) => {
            const { page } = await context.db.skills.findMany({ where: { userId: OWNER } });

            return page.map((row: { _id: string }) => row._id);
        });

        registry.set("plugins_export:pluginForSelection", wrapper);
        between.edit = async () => {
            await harness.run(async (context: any) => await context.db.patch("skills", skillIds[0], { instructions: "Edited right after the plugin lookup." }));
        };

        try {
            await expect(
                harness.withIdentity({ userId: OWNER } as never).action(procedureAt("plugins_export_action", "exportPlugin"), {
                    groupChatIds: [],
                    name: "Daily brief",
                    skillIds,
                    triggerIds: [],
                } as never),
            ).rejects.toThrow("changed while it was being exported");
        } finally {
            registry.set("plugins_export:pluginForSelection", original);
            between.edit = undefined;
        }
    });

    it("refuses a file whose skill only changed its slug between the two reads", async () => {
        const original = registry.get("plugins_export:pluginForSelection");
        const { v } = await import("lunorash/server");
        const wrapper = internalQuery
            .input({ groupChatIds: v.array(v.string()), skillIds: v.array(v.string()), triggerIds: v.array(v.string()), userId: v.string() })
            .output(v.any())
            .query(async ({ args, ctx }) => {
                const answer = await ctx.runQuery(original as never, args as never);

                await between.edit?.();

                return answer;
            });
        const skillIds = await harness.run(async (context: any) => {
            const { page } = await context.db.skills.findMany({ where: { userId: OWNER } });

            return page.map((row: { _id: string }) => row._id);
        });

        registry.set("plugins_export:pluginForSelection", wrapper);
        between.edit = async () => {
            await harness.run(async (context: any) => await context.db.patch("skills", skillIds[0], { slug: "renamed-after-lookup" }));
        };

        try {
            await expect(
                harness.withIdentity({ userId: OWNER } as never).action(procedureAt("plugins_export_action", "exportPlugin"), {
                    groupChatIds: [],
                    name: "Daily brief",
                    skillIds,
                    triggerIds: [],
                } as never),
            ).rejects.toThrow("changed while it was being exported");
        } finally {
            registry.set("plugins_export:pluginForSelection", original);
            between.edit = undefined;
        }
    });

    it("exports a whole install through the ordinary bundle export as a plain bundle that the bundle import accepts", async () => {
        const skillIds = await harness.run(async (context: any) => {
            const { page } = await context.db.skills.findMany({ where: { userId: OWNER } });

            return page.map((row: { _id: string }) => row._id);
        });
        const { markdown } = (await harness.withIdentity({ userId: OWNER } as never).action(procedureAt("skills_bundle", "exportBundle"), {
            groupChatIds: [],
            name: "Daily brief",
            skillIds,
            triggerIds: [],
        } as never)) as { markdown: string };

        expect(markdown).toMatch(PLAIN_HEADER_RE);
        expect(markdown).not.toContain("plugin:");

        const parsed = parseBundleMarkdown(markdown);

        expect(parsed.ok).toBe(true);

        const imported = (await harness.withIdentity({ userId: "owner-b" } as never).action(procedureAt("skills_bundle", "importBundle"), {
            importId: crypto.randomUUID(),
            markdown,
            selected: skillIds.map((_id: string, index: number) => `skill:${String(index)}`),
        } as never)) as { items: unknown[] };

        expect(imported.items).toHaveLength(skillIds.length);
    });

    it("writes the installed skills under their declared keys, and the file reads back with the same keys", async () => {
        const skillIds = await harness.run(async (context: any) => {
            const { page } = await context.db.skills.findMany({ where: { userId: OWNER } });

            return page.map((row: { _id: string }) => row._id);
        });

        const { markdown } = (await harness.withIdentity({ userId: OWNER } as never).action(procedureAt("plugins_export_action", "exportPlugin"), {
            groupChatIds: [],
            name: "Daily brief",
            skillIds,
            triggerIds: [],
        } as never)) as { markdown: string };

        expect(markdown).toContain(`bundle: 2\nplugin: ${SLUG}\npluginVersion: 1.0.0\n`);
        expect(markdown).toContain("## skill: analyst {key=analyst}");
        expect(markdown).toContain("## skill: critic {key=critic}");

        const parsed = parseBundleMarkdown(markdown);

        expect(parsed.ok && parsed.bundle.entries.map((entry) => entry.declaredKey)).toStrictEqual(["analyst", "critic"]);
    });
});
