/**
 * An update removes the skills it drops that are sure to go before it creates: a free account at its skill limit can swap one skill
 * for another, and the new skill takes the dropped one's slug. Sure means the owner's group-chat index is complete (and the rest of
 * `early-removal.ts`); without it the order is create, then remove.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi } from "../../test/registered-api";
import { schemaWithShardedTables } from "../lib/test-schema";
import { buildBundleMarkdown } from "../skills/bundle-format";
import { withPluginHeader } from "./export";
import { LEASE_MS, bodyHash, confirmationHash } from "./logic";
import { detachSkill, setAsideSlug, slugToRestore } from "./set-aside";
import { restoreSetAsideBatch } from "./set-aside-settle";
import { insertSkill } from "../skills/create-skill";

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
        throw new Error(`update-action.test: ${module}.${name} is not exported`);
    }

    return procedure as never;
};

type PreviewResult = { generation: number; installId: string; plan: { action: string; entryKey: string }[]; targetVersion: string };

const RE_FREE_LIMIT = /limited to 5 skills/;
const SLUG_SHAPE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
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

describe("plugin update: early removal", () => {
    let harness: ReturnType<typeof lunoraTest>;
    let firstFile: { bodyHash: string; contentHash: string; markdown: string };

    const as = () => harness.withIdentity({ userId: OWNER } as never);
    const run = async <T>(function_: (context: any) => Promise<T>): Promise<T> => await harness.run(async (context: any) => await function_(context));
    const skillSlugs = async (): Promise<string[]> =>
        await run(async (context) => {
            const { page } = await context.db.skills.findMany({ where: { userId: OWNER } });

            return page.map((row: { slug: string }) => row.slug).toSorted((a: string, b: string) => a.localeCompare(b));
        });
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

    beforeEach(async () => {
        session.plan = "free";
        harness = lunoraTest(schemaWithShardedTables(["skills", "skillStats", "userSkills", "skillHistory"]) as never);

        const first = await fileOf(FIVE, "1.0.0");

        firstFile = first;
        await as().action(procedureAt("plugins_install_action", "installPlugin"), { contentHash: first.contentHash, markdown: first.markdown } as never);
    });

    afterEach(() => {
        vi.useRealTimers();
        session.plan = "premium";
        harness.close();
    });

    it("swaps one skill for another at the free limit, and the new one takes the freed slug", async () => {
        await completeIndex();
        const next = await fileOf(SWAPPED, "1.1.0");

        await expect(apply(next)).resolves.toMatchObject({ skipped: [] });

        expect(await skillSlugs()).toStrictEqual(["a", "b", "c", "d", "e"]);
        expect(await installRow()).toMatchObject({ status: "installed", version: "1.1.0" });

        // The slug is part of the hash: planned again, nothing differs.
        const again = await preview(next.markdown);

        expect(again.plan.every((step) => step.action === "same")).toBe(true);
    });

    it("removes nothing early below the limit when the new skill does not want the dropped slug, and a failed create keeps the old skill", async () => {
        session.plan = "premium";
        await completeIndex();
        const next = await fileOf([...FIVE.slice(0, 4), ["f", "f"]], "1.1.0");
        const create = procedureAt("skills_create_skill", "createPluginSkill") as { handler: (...args: unknown[]) => unknown };
        const spy = vi.spyOn(create, "handler").mockRejectedValueOnce(new Error("create failed"));

        try {
            await expect(apply(next)).rejects.toMatchObject({
                code: "BAD_REQUEST",
                message: '"f" could not be imported (create failed). Nothing was imported.',
            });
        } finally {
            spy.mockRestore();
        }

        expect(await skillSlugs()).toStrictEqual(["a", "b", "c", "d", "e"]);

        await apply(next);

        expect(await skillSlugs()).toStrictEqual(["a", "b", "c", "d", "f"]);
        const again = await preview(next.markdown);

        expect(again.plan.every((step) => step.action === "same")).toBe(true);
    });

    it("does not set aside a rated skill the update drops, so a free account at the limit is not left over it", async () => {
        await completeIndex();

        const rated = (await rowE())!;

        await run(async (context) => {
            const stats = await context.db.skillStats.findFirst({ where: { skillId: rated._id } });

            await context.db.patch("skillStats", stats._id, { rating: 5, ratingCount: 1 });
        });

        // A rated skill is detached, not deleted, when it goes: it would not free the slot, so the create is refused as it always was.
        await expect(apply(await fileOf(SWAPPED, "1.1.0"))).rejects.toMatchObject({
            code: "UNPROCESSABLE",
            message: "Free accounts are limited to 5 skills. Upgrade to Pro for unlimited skills.",
        });

        expect(await setAsideRows()).toHaveLength(0);
        expect(await skillSlugs()).toStrictEqual(["a", "b", "c", "d", "e"]);
    });

    it("a failed update that returns the install to installed clears the pending target version", async () => {
        session.plan = "premium";
        await completeIndex();

        const next = await fileOf([...FIVE.slice(0, 4), ["f", "f"]], "1.1.0");
        const create = procedureAt("skills_create_skill", "createPluginSkill") as { handler: (...args: unknown[]) => unknown };
        const spy = vi.spyOn(create, "handler").mockRejectedValueOnce(new Error("create failed"));

        try {
            await expect(apply(next)).rejects.toMatchObject({
                code: "BAD_REQUEST",
                message: '"f" could not be imported (create failed). Nothing was imported.',
            });
        } finally {
            spy.mockRestore();
        }

        const row = await installRow();

        expect(row).toMatchObject({ status: "installed", version: "1.0.0" });
        expect(row.targetVersion ?? row.version).toBe("1.0.0");
    });

    it("keeps today's order when the owner's index is not complete: the free limit refuses the create", async () => {
        const next = await fileOf(SWAPPED, "1.1.0");

        await expect(apply(next)).rejects.toMatchObject({
            code: "UNPROCESSABLE",
            message: "Free accounts are limited to 5 skills. Upgrade to Pro for unlimited skills.",
        });
        expect(await skillSlugs()).toStrictEqual(["a", "b", "c", "d", "e"]);
    });

    it("refuses the preview of an extra skill a free account at its limit cannot add, even after every removal that is sure", async () => {
        await completeIndex();
        const next = await fileOf([...FIVE, ["f", "f"]], "1.1.0");

        await expect(preview(next.markdown)).rejects.toThrow(RE_FREE_LIMIT);
        await expect(apply(next)).rejects.toThrow(RE_FREE_LIMIT);
        expect(await skillSlugs()).toStrictEqual(["a", "b", "c", "d", "e"]);
        expect(await installRow()).toMatchObject({ status: "installed", version: "1.0.0" });
    });

    it("without an index a premium account gets the -2 slug, as before", async () => {
        session.plan = "premium";
        const next = await fileOf(SWAPPED, "1.1.0");

        await apply(next);

        expect(await skillSlugs()).toStrictEqual(["a", "b", "c", "d", "e-2"]);
    });

    it("does not remove early a skill that an edit made the owner's", async () => {
        // The detached skill stays the owner's and counts against the limit, so a free account would be refused the new one.
        session.plan = "premium";
        await completeIndex();
        const { page } = await run(async (context) => await context.db.skills.findMany({ where: { slug: "e" } }));
        const [edited] = page;

        await run(async (context) => await context.db.patch("skills", edited._id, { instructions: "Changed by the owner." }));

        const next = await fileOf(SWAPPED, "1.1.0");
        const shown = await preview(next.markdown);

        expect(shown.plan).toContainEqual(expect.objectContaining({ action: "detach", entryKey: "skill:e" }));
    });

    it("stops before any create when a skill that was sure to go is kept after all", async () => {
        await completeIndex();
        const setAsideChild = procedureAt("plugins_update_apply", "setAsideChild") as { handler: (...args: unknown[]) => unknown };
        const spy = vi.spyOn(setAsideChild, "handler").mockResolvedValue(false);

        try {
            await expect(apply(await fileOf(SWAPPED, "1.1.0"))).rejects.toThrow("in use now");
        } finally {
            spy.mockRestore();
        }

        expect(await skillSlugs()).toStrictEqual(["a", "b", "c", "d", "e"]);
        expect(await installRow()).toMatchObject({ status: "installed", version: "1.0.0" });
    });

    it("refuses to set a skill aside when the owner renamed it after the checks read it, and keeps the rename", async () => {
        await completeIndex();
        const setAsideChild = procedureAt("plugins_update_apply", "setAsideChild") as { handler: (ctx: any, args: unknown) => Promise<unknown> };
        const original = setAsideChild.handler.bind(setAsideChild);
        const spy = vi.spyOn(setAsideChild, "handler").mockImplementation(async (ctx, args) => {
            const stale = await ctx.db.skills.findFirst({ consistency: "primary", where: { name: "e", userId: OWNER } });

            // The owner's rename lands after this read: the checks that follow still see the old row.
            await ctx.db.patch("skills", stale._id, { slug: "e-renamed", updatedAt: stale.updatedAt + 1 });

            const db = new Proxy(ctx.db, {
                get: (target, key) =>
                    key === "skills"
                        ? new Proxy(target.skills, {
                              get: (skills, method) =>
                                  method === "findFirst"
                                      ? async (query: { where: { pluginMarker?: string } }) =>
                                            query.where.pluginMarker === undefined ? await skills.findFirst(query) : stale
                                      : Reflect.get(skills, method),
                          })
                        : Reflect.get(target, key),
            });

            return await original(new Proxy(ctx, { get: (target, key) => (key === "db" ? db : Reflect.get(target, key)) }), args);
        });

        try {
            await expect(apply(await fileOf(SWAPPED, "1.1.0"))).rejects.toThrow("changed while it was set aside");
        } finally {
            spy.mockRestore();
        }

        // The refusal rolls the whole step back, the simulated rename included: nothing was moved over it.
        expect(await setAsideRows()).toHaveLength(0);
        expect(await skillSlugs()).toStrictEqual(["a", "b", "c", "d", "e"]);
    });

    it("refuses to set a skill aside when the owner edited it in the same millisecond after the checks read it, and keeps the edit", async () => {
        await completeIndex();
        const setAsideChild = procedureAt("plugins_update_apply", "setAsideChild") as { handler: (ctx: any, args: unknown) => Promise<unknown> };
        const original = setAsideChild.handler.bind(setAsideChild);
        const spy = vi.spyOn(setAsideChild, "handler").mockImplementation(async (ctx, args) => {
            const stale = await ctx.db.skills.findFirst({ consistency: "primary", where: { name: "e", userId: OWNER } });

            // The owner's edit keeps updatedAt and lands after this read: the checks that follow still see the old row.
            await ctx.db.patch("skills", stale._id, { instructions: "edited by the owner" });

            const db = new Proxy(ctx.db, {
                get: (target, key) =>
                    key === "skills"
                        ? new Proxy(target.skills, {
                              get: (skills, method) =>
                                  method === "findFirst"
                                      ? async (query: { where: { pluginMarker?: string } }) =>
                                            query.where.pluginMarker === undefined ? await skills.findFirst(query) : stale
                                      : Reflect.get(skills, method),
                          })
                        : Reflect.get(target, key),
            });

            return await original(new Proxy(ctx, { get: (target, key) => (key === "db" ? db : Reflect.get(target, key)) }), args);
        });

        try {
            await expect(apply(await fileOf(SWAPPED, "1.1.0"))).rejects.toThrow("changed while it was set aside");
        } finally {
            spy.mockRestore();
        }

        // The refusal rolls the whole step back, the simulated edit included: nothing was moved over it.
        expect(await setAsideRows()).toHaveLength(0);
        expect(await skillSlugs()).toStrictEqual(["a", "b", "c", "d", "e"]);
    });

    const setAsideRows = async () =>
        await run(async (context) => {
            const { page } = await context.db.skills.findMany({ where: { pluginSetAsideAt: { isNull: false }, userId: OWNER } });

            return page;
        });
    const rowE = async () =>
        await run(async (context) => {
            const row = await context.db.skills.findFirst({ where: { name: "e", userId: OWNER } });

            return row as { _id: string; slug: string } | null;
        });

    it("a failed create after the set-aside keeps the skill's id, stats and slug, and the install is not partial", async () => {
        await completeIndex();
        const before = (await rowE())!;

        await run(async (context) => await context.db.insert("skillStats", { skillId: before._id, usageCount: 7 } as never));

        const next = await fileOf(SWAPPED, "1.1.0");
        const create = procedureAt("skills_create_skill", "createPluginSkill") as { handler: (...args: unknown[]) => unknown };
        const spy = vi.spyOn(create, "handler").mockRejectedValueOnce(new Error("create failed"));

        try {
            await expect(apply(next)).rejects.toMatchObject({
                code: "BAD_REQUEST",
                message: '"e" could not be imported (create failed). Nothing was imported.',
            });
        } finally {
            spy.mockRestore();
        }

        const after = (await rowE())!;

        expect(after._id).toBe(before._id);
        expect(after.slug).toBe("e");
        expect(await setAsideRows()).toHaveLength(0);
        expect(await skillSlugs()).toStrictEqual(["a", "b", "c", "d", "e"]);
        expect(await installRow()).toMatchObject({ partial: false, status: "installed", version: "1.0.0" });
        const stats = await run(async (context) => {
            const { page } = await context.db.skillStats.findMany({ where: { skillId: before._id } });

            return page;
        });

        expect(stats.some((row: { usageCount?: number }) => row.usageCount === 7)).toBe(true);

        // The link's hash follows the restored slug: the same update run again finishes, and the skill is not read as edited.
        await expect(apply(next)).resolves.toMatchObject({ skipped: [] });
        expect(await skillSlugs()).toStrictEqual(["a", "b", "c", "d", "e"]);
        expect(await installRow()).toMatchObject({ status: "installed", version: "1.1.0" });
        expect(await rowE()).not.toMatchObject({ _id: before._id });
        const again = await preview(next.markdown);

        expect(again.plan.every((step) => step.action === "same")).toBe(true);
    });

    const createExtra = async () =>
        await run(
            async (context) =>
                await insertSkill(
                    context,
                    { isPremium: false, userId: OWNER },
                    { description: "x", instructions: "y", name: "extra", slug: "extra", source: { type: "editor" } },
                ),
        );

    it("a set-aside skill still counts for a skill created outside the plugin, however fresh, so a failed update cannot leave six", async () => {
        const before = (await rowE())!;

        for (const setAsideAt of [Date.now(), Date.now() - LEASE_MS - 1000]) {
            await run(async (context) => await context.db.patch("skills", before._id, { pluginSetAsideAt: setAsideAt }));
            await expect(createExtra()).rejects.toThrow("limited to 5 skills");
        }
    });

    it("a free account at the limit swaps a skill: the set-aside one is deleted by the removal after the creates", async () => {
        await completeIndex();
        const before = (await rowE())!;

        await apply(await fileOf(SWAPPED, "1.1.0"));

        expect(await setAsideRows()).toHaveLength(0);
        expect(await skillSlugs()).toStrictEqual(["a", "b", "c", "d", "e"]);
        expect(await rowE()).not.toMatchObject({ _id: before._id });
        expect(await run(async (context) => await context.db.skills.findFirst({ where: { _id: before._id } }))).toBeNull();
    });

    it("keeps the skill set aside when a removal fails after the creates, and the repair that finishes the update deletes it", async () => {
        await completeIndex();
        const before = (await rowE())!;
        const next = await fileOf(SWAPPED, "1.1.0");
        const finish = procedureAt("plugins_update_apply", "removeChild") as { handler: (...args: unknown[]) => unknown };
        const spy = vi.spyOn(finish, "handler").mockRejectedValueOnce(new Error("remove failed"));

        try {
            await expect(apply(next)).rejects.toThrow("remove failed");
        } finally {
            spy.mockRestore();
        }

        // The creates committed: the dropped skill is not restored (a free account would sit at six), it waits for the repair.
        expect(await setAsideRows()).toHaveLength(1);
        expect(await installRow()).toMatchObject({ partial: true, status: "needs-repair" });

        await as().action(procedureAt("plugins_repair_resume", "repairPlugin"), {
            contentHash: next.contentHash,
            markdown: next.markdown,
            pluginSlug: SLUG,
        } as never);

        expect(await setAsideRows()).toHaveLength(0);
        expect(await run(async (context) => await context.db.skills.findFirst({ where: { _id: before._id } }))).toBeNull();
        expect(await skillSlugs()).toStrictEqual(["a", "b", "c", "d", "e"]);
        expect(await installRow()).toMatchObject({ status: "installed", version: "1.1.0" });
    });

    it("a set-aside skill the stopped update never restored is restored by repair, with its slug and a link that still reads unedited", async () => {
        await completeIndex();
        const before = (await rowE())!;
        const next = await fileOf(SWAPPED, "1.1.0");
        const create = procedureAt("skills_create_skill", "createPluginSkill") as { handler: (...args: unknown[]) => unknown };
        const restore = procedureAt("plugins_update_apply", "restoreSetAside") as { handler: (...args: unknown[]) => unknown };
        const createSpy = vi.spyOn(create, "handler").mockRejectedValueOnce(new Error("create failed"));
        const restoreSpy = vi.spyOn(restore, "handler").mockRejectedValue(new Error("restore failed"));
        const fail = procedureAt("plugins_update_apply", "failUpdate") as { handler: (...args: unknown[]) => unknown };
        // The action stops for good: neither the restore nor the failure step lands.
        const failSpy = vi.spyOn(fail, "handler").mockRejectedValue(new Error("fail step lost"));

        try {
            await expect(apply(next)).rejects.toMatchObject({
                code: "BAD_REQUEST",
                message: '"e" could not be imported (create failed). Nothing was imported.',
            });
        } finally {
            createSpy.mockRestore();
            restoreSpy.mockRestore();
            failSpy.mockRestore();
        }

        // Stuck: set aside, moved slug, install still updating.
        expect(await setAsideRows()).toHaveLength(1);
        expect(await rowE()).not.toMatchObject({ slug: "e" });

        const install = (await installRow()) as { _id: string; status: string };

        expect(install.status).toBe("updating");
        await run(async (context) => await context.db.patch("pluginInstalls", install._id, { leaseUntil: Date.now() - 1000 }));

        await as().action(procedureAt("plugins_repair_resume", "repairPlugin"), {
            contentHash: firstFile.contentHash,
            markdown: firstFile.markdown,
            pluginSlug: SLUG,
        } as never);

        expect(await setAsideRows()).toHaveLength(0);
        expect(await rowE()).toMatchObject({ _id: before._id, slug: "e" });
        expect(await installRow()).toMatchObject({ status: "installed", version: "1.0.0" });

        // The update run again finishes, and the restored skill reads as unedited.
        await expect(apply(next)).resolves.toMatchObject({ skipped: [] });
        expect(await skillSlugs()).toStrictEqual(["a", "b", "c", "d", "e"]);
    });

    it("a restore that fails leaves the install needs-repair, and repair deletes the set-aside skill and creates the new one", async () => {
        await completeIndex();
        const oldE = (await rowE())!;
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

        expect(await setAsideRows()).toHaveLength(1);
        expect(await installRow()).toMatchObject({ status: "needs-repair" });

        await as().action(procedureAt("plugins_repair_resume", "repairPlugin"), {
            contentHash: next.contentHash,
            markdown: next.markdown,
            pluginSlug: SLUG,
        } as never);

        expect(await setAsideRows()).toHaveLength(0);
        expect(await skillSlugs()).toStrictEqual(["a", "b", "c", "d", "e"]);
        // The old row is gone; the skill at slug `e` is the one the new file made.
        expect(await run(async (context) => await context.db.skills.findFirst({ where: { _id: oldE._id } }))).toBeNull();
        expect(await rowE()).toMatchObject({ slug: "e" });
        expect((await rowE())!._id).not.toBe(oldE._id);
        expect(await installRow()).toMatchObject({ status: "installed", version: "1.1.0" });
    });

    it("restoreSetAside refuses after a takeover bumped the generation, and changes no skill", async () => {
        const before = (await rowE())!;
        const install = (await installRow()) as { _id: string; generation: number };
        const moved = setAsideSlug("e", 1, before._id);

        await run(async (context) => await context.db.patch("skills", before._id, { pluginSetAsideAt: 1, pluginSetAsideSlug: "e", slug: moved }));
        await run(async (context) => await context.db.patch("pluginInstalls", install._id, { generation: install.generation + 1, status: "updating" }));

        const restore = procedureAt("plugins_update_apply", "restoreSetAside") as { handler: (...args: unknown[]) => Promise<unknown> };

        await expect(run(async (context) => await restore.handler(context, { generation: install.generation, installId: install._id }))).rejects.toMatchObject({
            code: "CONFLICT",
            message: "STALE_LEASE: this install was taken over by another action",
        });
        expect(await rowE()).toMatchObject({ pluginSetAsideAt: 1, slug: moved });
    });

    it("restoreSetAside's fence is a conditional write: a read that still shows the old generation does not let a takeover through", async () => {
        const before = (await rowE())!;
        const install = (await installRow()) as { _id: string; generation: number };
        const moved = setAsideSlug("e", 1, before._id);

        await run(async (context) => await context.db.patch("skills", before._id, { pluginSetAsideAt: 1, pluginSetAsideSlug: "e", slug: moved }));
        await run(async (context) => await context.db.patch("pluginInstalls", install._id, { generation: install.generation + 1, status: "updating" }));

        const restore = procedureAt("plugins_update_apply", "restoreSetAside") as { handler: (...args: unknown[]) => Promise<unknown> };
        const stale = { ...(await installRow()), generation: install.generation, leaseUntil: Date.now() + 60_000, status: "updating" };

        // A lagging replica: every `pluginInstalls` read shows the install as it was before the takeover.
        await expect(
            run(async (context) => {
                const db = new Proxy(context.db, {
                    get: (target, key) =>
                        key === "pluginInstalls"
                            ? new Proxy(target.pluginInstalls, { get: (table, name) => (name === "findFirst" ? async () => stale : table[name]) })
                            : target[key],
                });
                const ctx = Object.assign(Object.create(Object.getPrototypeOf(context) as object), context, { db });

                return await restore.handler(ctx, { generation: install.generation, installId: install._id });
            }),
        ).rejects.toMatchObject({ code: "CONFLICT", message: "STALE_LEASE: this install was taken over by another action" });
        expect(await rowE()).toMatchObject({ pluginSetAsideAt: 1, slug: moved });
    });

    it("restoreSetAside stamps the install row when it holds the lease", async () => {
        const install = (await installRow()) as { _id: string; generation: number };

        await run(
            async (context) => await context.db.patch("pluginInstalls", install._id, { leaseUntil: Date.now() + 60_000, status: "updating", updatedAt: 1 }),
        );

        const restore = procedureAt("plugins_update_apply", "restoreSetAside") as { handler: (...args: unknown[]) => Promise<unknown> };

        vi.useFakeTimers({ now: 1_800_000_000_000, toFake: ["Date"] });
        await run(async (context) => await restore.handler(context, { generation: install.generation, installId: install._id }));
        expect(((await installRow()) as { updatedAt: number }).updatedAt).toBe(1_800_000_000_000);
    });

    it("detaching a set-aside skill clears the mark and gives its old slug back when free, else keeps the moved one", async () => {
        const before = (await rowE())!;
        const moved = setAsideSlug("e", 1, before._id);

        await run(async (context) => await context.db.patch("skills", before._id, { pluginSetAsideAt: 1, pluginSetAsideSlug: "e", slug: moved }));
        await run(async (context) => {
            const row = await context.db.skills.findFirst({ where: { _id: before._id } });

            await detachSkill(context, row);
        });

        expect(await rowE()).toMatchObject({ _id: before._id, slug: "e" });
        expect(await setAsideRows()).toHaveLength(0);
        expect(await rowE()).toMatchObject({ pluginInstallId: "", pluginMarker: "" });

        // The old slug is taken: the moved one stays.
        await run(async (context) => await context.db.patch("skills", before._id, { pluginSetAsideAt: 1, pluginSetAsideSlug: "d", slug: moved }));
        await run(async (context) => {
            const row = await context.db.skills.findFirst({ where: { _id: before._id } });

            await detachSkill(context, row);
        });

        expect(await rowE()).toMatchObject({ slug: moved });
        expect(await setAsideRows()).toHaveLength(0);
    });

    it("restores set-aside skills in bounded batches", async () => {
        const rows = await run(async (context) => {
            const { page } = await context.db.skills.findMany({ where: { userId: OWNER } });

            return page;
        });
        const install = (await installRow()) as { _id: string };

        for (const row of rows.slice(0, 4)) {
            await run(async (context) => await context.db.patch("skills", row._id, { pluginSetAsideAt: 1, pluginSetAsideSlug: row.slug }));
        }

        const batch = async () => await run(async (context) => await restoreSetAsideBatch(context, install._id));

        await expect(batch()).resolves.toStrictEqual({ more: true });
        expect(await setAsideRows()).toHaveLength(1);
        await expect(batch()).resolves.toStrictEqual({ more: false });
        expect(await setAsideRows()).toHaveLength(0);
    });

    it("restores a wanted set-aside skill that sits past the first 25 rows of the install's set-aside skills", async () => {
        const install = (await installRow()) as { _id: string };
        const wanted = await run(async (context) => {
            const { page } = await context.db.skills.findMany({ where: { userId: OWNER } });
            const { _creationTime, _id, ...fields } = page[0];
            const aside = async (key: string) =>
                await context.db.insert("skills", {
                    ...fields,
                    name: key,
                    pluginInstallId: install._id,
                    pluginMarker: `${install._id}:${key}`,
                    pluginSetAsideAt: 1,
                    pluginSetAsideSlug: key,
                    slug: `${key}-aside`,
                });

            for (let index = 0; index < 26; index += 1) {
                await aside(`other-${String(index)}`);
            }

            return await aside("wanted");
        });

        await expect(run(async (context) => await restoreSetAsideBatch(context, install._id, new Set(["wanted"])))).resolves.toStrictEqual({ more: false });

        const rows = await run(async (context) => await context.db.skills.findFirst({ where: { _id: wanted } }));

        expect(rows?.pluginSetAsideAt).toBeUndefined();
    });

    it("the moved slug never ends in a hyphen before the suffix, so it stays a valid slug", () => {
        const slug = `${"a".repeat(39)}-bcd`;
        const moved = setAsideSlug(slug, 123_456, "01HZABCDEF123456");

        expect(moved).not.toContain("--");
        expect(moved).toMatch(SLUG_SHAPE);
        expect(moved.length).toBeLessThanOrEqual(64);
    });

    it("gives two skills that share a 40-character prefix different moved slugs, and the restore still recognises each", async () => {
        const prefix = "a".repeat(40);
        const [first, second] = [`${prefix}-one`, `${prefix}-two`];
        const [one, two] = [setAsideSlug(first, 123_456, "skill-id-aaaaaa"), setAsideSlug(second, 123_456, "skill-id-bbbbbb")];

        expect(one).not.toBe(two);
        expect(one).toMatch(SLUG_SHAPE);
        expect(one.length).toBeLessThanOrEqual(64);

        const rows = await run(async (context) => {
            const { page } = await context.db.skills.findMany({ where: { userId: OWNER } });

            return page.slice(0, 2);
        });
        const moves = [first, second].map((slug, index) => {
            return { id: rows[index]._id as string, moved: setAsideSlug(slug, 123_456, rows[index]._id as string), slug };
        });

        expect(moves[0]!.moved).not.toBe(moves[1]!.moved);

        for (const move of moves) {
            await run(
                async (context) => await context.db.patch("skills", move.id, { pluginSetAsideAt: 123_456, pluginSetAsideSlug: move.slug, slug: move.moved }),
            );
        }

        for (const move of moves) {
            const row = await run(async (context) => await context.db.skills.findFirst({ where: { _id: move.id } }));

            expect(await run(async (context) => await slugToRestore(context, row))).toBe(move.slug);
        }
    });

    it("an update that creates no skill passes for a free account over its skill limit", async () => {
        // Seven skills against a limit of five, as after a lapsed subscription; the update only rewrites a skill the plugin has.
        await run(async (context) => {
            for (const slug of ["mine-1", "mine-2"]) {
                await context.db.insert("skills", { ...skill(slug), enabled: true, source: { type: "editor" }, userId: OWNER, visibility: "private" });
            }
        });
        await completeIndex();

        const rewritten = FIVE.map(([key, slug]) => {
            return { key, kind: "skill" as const, skill: key === "a" ? { ...skill(slug), instructions: "Be sharper." } : skill(slug) };
        });
        const body = buildBundleMarkdown({ description: "", items: rewritten, name: "Daily brief" });
        const contentHash = await bodyHash(body);
        const next = {
            contentHash: await confirmationHash(contentHash, SLUG, "1.1.0"),
            markdown: withPluginHeader(body, { contentHash, slug: SLUG, version: "1.1.0" }),
        };

        const planned = await preview(next.markdown);

        expect(planned.plan).toContainEqual(expect.objectContaining({ action: "update", entryKey: "skill:a" }));
        await expect(apply(next)).resolves.toMatchObject({ skipped: [] });
        expect(await installRow()).toMatchObject({ status: "installed", version: "1.1.0" });
        expect(await skillSlugs()).toHaveLength(7);
    });
});
