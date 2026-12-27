/**
 * Repair of an update that stopped after it set a skill aside: the set-aside skill is deleted only once the repair's creates are
 * done, so a create that fails again does not cost the person the original.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi } from "../../test/registered-api";
import { schemaWithShardedTables } from "../lib/test-schema";
import { buildBundleMarkdown } from "../skills/bundle-format";
import { withPluginHeader } from "./export";
import { bodyHash, confirmationHash } from "./logic";

const registry = vi.hoisted(() => new Map<string, unknown>());
const session = vi.hoisted(() => {
    return { plan: "premium" };
});

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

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
    chat_group_skill_index_backfill: async () => await import("../chat/group/skill-index-backfill"),
    lib_claim_once: async () => await import("../lib/claim-once"),
    plugins_install_action: async () => await import("./install-action"),
    plugins_install_steps: async () => await import("./install-steps"),
    plugins_repair_resume: async () => await import("./repair-resume"),
    plugins_update: async () => await import("./update"),
    plugins_update_apply: async () => await import("./update-apply"),
    skills_bundle: async () => await import("../skills/bundle"),
    skills_create_skill: async () => await import("../skills/create-skill"),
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
        throw new Error(`repair-set-aside.test: ${module}.${name} is not exported`);
    }

    return procedure as never;
};

type PreviewResult = { generation: number; installId: string; plan: { action: string; entryKey: string }[]; targetVersion: string };

const OWNER = "owner-a";
const SLUG = "daily-brief";

const skill = (slug: string) => {
    return { description: `${slug} skill`, instructions: `Be the ${slug}.`, name: slug, slug };
};

/** A plugin file with the given skills (key, slug), at `version`. */
const fileOf = async (skills: [string, string][], version: string) => {
    const body = buildBundleMarkdown({
        description: "",
        items: skills.map(([key, slug]) => {
            return { key, kind: "skill" as const, skill: skill(slug) };
        }),
        name: "Daily brief",
    });
    const contentHash = await bodyHash(body);

    return {
        bodyHash: contentHash,
        contentHash: await confirmationHash(contentHash, SLUG, version),
        markdown: withPluginHeader(body, { contentHash, slug: SLUG, version }),
    };
};

const FIVE: [string, string][] = ["a", "b", "c", "d", "e"].map((key) => [key, key]);
// The fifth skill is replaced by another key that wants the same slug.
const SWAPPED: [string, string][] = [...FIVE.slice(0, 4), ["e-two", "e"]];

describe("repair: a skill the update set aside", () => {
    let harness: ReturnType<typeof lunoraTest>;
    const as = () => harness.withIdentity({ userId: OWNER } as never);
    const run = async <T>(function_: (context: any) => Promise<T>): Promise<T> => await harness.run(async (context: any) => await function_(context));
    const installRow = async () =>
        await run(async (context) => {
            const { page } = await context.db.pluginInstalls.findMany({ where: { userId: OWNER } });

            return page[0];
        });
    const completeIndex = async () => await run(async (context) => await context.db.insert("groupChatSkillIndex", { completedAt: Date.now(), userId: OWNER }));
    const preview = async (markdown: string) => (await as().action(procedureAt("plugins_update", "previewUpdate"), { markdown } as never)) as PreviewResult;
    const apply = async (file: { contentHash: string; markdown: string }) => {
        const shown = await preview(file.markdown);

        return await as().action(procedureAt("plugins_update", "updatePlugin"), {
            confirmDowngrade: false,
            contentHash: file.contentHash,
            expectedGeneration: shown.generation,
            expectedInstallId: shown.installId,
            expectedVersion: shown.targetVersion,
            markdown: file.markdown,
        } as never);
    };
    const skillById = async (id: string) => await run(async (context) => await context.db.skills.findFirst({ where: { _id: id } }));
    const repair = async (file: { contentHash: string; markdown: string }) =>
        await as().action(procedureAt("plugins_repair_resume", "repairPlugin"), {
            contentHash: file.contentHash,
            markdown: file.markdown,
            pluginSlug: SLUG,
        } as never);

    beforeEach(async () => {
        session.plan = "free";
        harness = lunoraTest(schemaWithShardedTables(["skills", "skillStats", "userSkills", "skillHistory"]) as never);

        const first = await fileOf(FIVE, "1.0.0");

        await as().action(procedureAt("plugins_install_action", "installPlugin"), { contentHash: first.contentHash, markdown: first.markdown } as never);
    });

    afterEach(() => {
        session.plan = "premium";
        harness.close();
    });

    it("keeps the set-aside skill when the repair's create fails, and deletes it once the create has committed", async () => {
        await completeIndex();

        const oldE = (await run(async (context) => await context.db.skills.findFirst({ where: { name: "e", userId: OWNER } })))!;
        const next = await fileOf(SWAPPED, "1.1.0");
        const create = procedureAt("skills_create_skill", "createPluginSkill") as { handler: (...args: unknown[]) => unknown };
        const restore = procedureAt("plugins_update_apply", "restoreSetAside") as { handler: (...args: unknown[]) => unknown };
        const createSpy = vi.spyOn(create, "handler").mockRejectedValueOnce(new Error("create failed"));
        const restoreSpy = vi.spyOn(restore, "handler").mockRejectedValue(new Error("restore failed"));

        try {
            await expect(apply(next)).rejects.toMatchObject({
                code: "BAD_REQUEST",
                message: '"e" could not be imported (create failed). Nothing was imported.',
            });
        } finally {
            createSpy.mockRestore();
            restoreSpy.mockRestore();
        }

        expect(await installRow()).toMatchObject({ status: "needs-repair" });

        // The repair's own create stops too (a rate limit, say): the original skill must still be there.
        const again = vi.spyOn(create, "handler").mockRejectedValue(new Error("rate limited"));
        const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);

        try {
            await expect(repair(next)).rejects.toMatchObject({
                code: "BAD_REQUEST",
                message: '"e" could not be imported (rate limited). Nothing was imported.',
            });
        } finally {
            again.mockRestore();
            quiet.mockRestore();
        }

        expect(await skillById(oldE._id)).toMatchObject({ _id: oldE._id });

        await repair(next);

        expect(await skillById(oldE._id)).toBeNull();
        expect(await installRow()).toMatchObject({ status: "installed", version: "1.1.0" });
    });
});
