import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";
import { createPluginSkill } from "../skills/create-skill";
import { skillRowHash } from "./entry-hash";
import { createInstallRow, finishInstall, recordCreated, recordIntent } from "./install-steps";
import { patchInstallIf } from "./held-install";
import { diffUpdate, markerFor } from "./logic";
import { loadInstalledForUpdate } from "./update";
import { beginUpdate, failUpdate, finishUpdate, removeChild, setAsideChild, updateSkillChild } from "./update-apply";

// The fields each write to a skill row sets, in order: a version number must not advance ahead of the history row it describes.
const skillWrites = vi.hoisted(() => {
    return { before: undefined as undefined | ((db: any) => Promise<void>), calls: [] as string[][], pendingAtVersion: undefined as undefined | string };
});

vi.mock("../lib/patch", async (importOriginal) => {
    const original = await importOriginal<typeof import("../lib/patch")>();

    return {
        ...original,
        patchRow: async (db: unknown, table: string, row: unknown, changes: object, guard?: never) => {
            if (table === "skills") {
                skillWrites.calls.push(Object.keys(changes));
                await skillWrites.before?.(db);

                if ("currentVersion" in changes) {
                    const { page } = await (db as any).pluginItems.findMany({ where: {} });

                    skillWrites.pendingAtVersion = page[0]?.pendingHash;
                }
            }

            return await original.patchRow(db as never, table as never, row as never, changes, guard);
        },
    };
});

// A write an owner makes on another shard while the rewrite runs: it lands after the rewrite's first read of the skill.
const interleaved = vi.hoisted(() => {
    return { write: undefined as undefined | ((context: any) => Promise<void>) };
});

vi.mock("../skills/validators", async (importOriginal) => {
    const original = await importOriginal<typeof import("../skills/validators")>();

    return {
        ...original,
        ensureSlugUnique: async (...arguments_: Parameters<typeof original.ensureSlugUnique>) => {
            const result = await original.ensureSlugUnique(...arguments_);

            await interleaved.write?.(arguments_[0]);

            return result;
        },
    };
});

// An owner's edit on another shard, landing right after the live hash was read.
const afterLiveHash = vi.hoisted(() => {
    return { write: undefined as undefined | (() => Promise<void>) };
});

vi.mock("./live-hash", async (importOriginal) => {
    const original = await importOriginal<typeof import("./live-hash")>();

    return {
        ...original,
        liveHashOf: async (...arguments_: Parameters<typeof original.liveHashOf>) => {
            const result = await original.liveHashOf(...arguments_);

            await afterLiveHash.write?.();

            return result;
        },
    };
});

const OWNER = "owner-a";
const SLUG = "daily-brief";
const HASH = "e".repeat(64);
const ANALYST = { description: "Analyst", instructions: "Analyse.", name: "Analyst", slug: "analyst" };
const REVISED = { ...ANALYST, instructions: "Analyse in detail." };

describe("applying an update", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(async () => {
        // The registry is lazy: a function is registered only once its module has been evaluated.
        const { loadAllFunctions } = await import("../_generated/functions");

        await loadAllFunctions();
        harness = lunoraTest(schema as never);
    });

    afterEach(() => {
        interleaved.write = undefined;
        harness.close();
    });

    const run = async <T>(function_: (context: any) => Promise<T>): Promise<T> => await harness.run(async (context: any) => await function_(context));

    /** An installed plugin with one skill child, created and linked as the install does it. */
    const installed = async () => {
        const first = await run(
            async (context) => await context.runMutation(createInstallRow, { contentHash: "f".repeat(64), pluginSlug: SLUG, userId: OWNER, version: "1.0.0" }),
        );
        const { installId } = first;
        const intentId = await run(
            async (context) =>
                await context.runMutation(recordIntent, {
                    contentHash: await skillRowHash(ANALYST),
                    entryKey: "skill:analyst",
                    generation: first.generation,
                    installId,
                    kind: "skill",
                    userId: OWNER,
                }),
        );
        const skillId = await run(
            async (context) =>
                await context.runMutation(createPluginSkill, {
                    ...ANALYST,
                    isPremium: true,
                    plan: "premium",
                    pluginInstallId: installId,
                    pluginMarker: markerFor(installId, "skill:analyst"),
                    source: { type: "plugin" as const, version: "1.0.0" },
                    userId: OWNER,
                }),
        );

        await run(async (context) => await context.runMutation(recordCreated, { generation: first.generation, installId, intentId, itemId: skillId }));
        await run(async (context) => await context.runMutation(finishInstall, { generation: first.generation, installId }));

        return { installId, skillId };
    };

    it("takes the metadata lengths skill creation takes, so a file the planner accepted is not refused after the claim", async () => {
        const { installId, skillId } = await installed();
        const generation = await run(
            async (context) => await context.runMutation(beginUpdate, { expectedGeneration: 1, installId, targetVersion: "1.1.0", userId: OWNER }),
        );
        const long = { category: "c".repeat(400), icon: "i".repeat(3000), tags: ["t".repeat(400)], version: "v".repeat(100) };

        await run(
            async (context) =>
                await context.runMutation(updateSkillChild, {
                    ...long,
                    contentHash: await skillRowHash({ ...REVISED, ...long }),
                    description: REVISED.description,
                    entryKey: "skill:analyst",
                    generation,
                    installId,
                    instructions: REVISED.instructions,
                    name: REVISED.name,
                    pluginVersion: "1.1.0",
                    slug: REVISED.slug,
                    userId: OWNER,
                }),
        );

        expect(await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }))).toMatchObject(long);
    });

    it("rewrites an unedited skill in place, links the new hash, and returns the install to installed at the new version", async () => {
        const { installId, skillId } = await installed();

        const generation = await run(
            async (context) => await context.runMutation(beginUpdate, { expectedGeneration: 1, installId, targetVersion: "1.1.0", userId: OWNER }),
        );

        await run(
            async (context) =>
                await context.runMutation(updateSkillChild, {
                    contentHash: await skillRowHash(REVISED),
                    description: REVISED.description,
                    entryKey: "skill:analyst",
                    generation,
                    installId,
                    instructions: REVISED.instructions,
                    name: REVISED.name,
                    pluginVersion: "1.1.0",
                    slug: REVISED.slug,
                    userId: OWNER,
                }),
        );
        await run(
            async (context) =>
                await context.runMutation(finishUpdate, { contentHash: await skillRowHash(REVISED), generation, installId, partial: false, version: "1.1.0" }),
        );

        const skill = await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }));
        const link = await run(async (context) => {
            const { page } = await context.db.pluginItems.findMany({ where: { installId } });

            return page[0];
        });
        const install = await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: installId } }));

        expect(skill).toMatchObject({ instructions: REVISED.instructions, source: { type: "plugin", version: "1.1.0" } });
        expect(link).toMatchObject({ contentHash: await skillRowHash(REVISED), pendingHash: "" });
        expect(install).toMatchObject({ status: "installed", version: "1.1.0" });
    });

    it("advances the skill's version in the last write, after its history row, so a later throw cannot keep a version without its history", async () => {
        const { installId, skillId } = await installed();
        const generation = await run(
            async (context) => await context.runMutation(beginUpdate, { expectedGeneration: 1, installId, targetVersion: "1.1.0", userId: OWNER }),
        );

        skillWrites.calls.length = 0;
        await run(
            async (context) =>
                await context.runMutation(updateSkillChild, {
                    contentHash: await skillRowHash(REVISED),
                    description: REVISED.description,
                    entryKey: "skill:analyst",
                    generation,
                    installId,
                    instructions: REVISED.instructions,
                    name: REVISED.name,
                    pluginVersion: "1.1.0",
                    slug: REVISED.slug,
                    userId: OWNER,
                }),
        );

        expect(skillWrites.calls.at(-1)).toEqual(["currentVersion"]);
        expect(skillWrites.calls.slice(0, -1).flat()).not.toContain("currentVersion");

        const skill = await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }));
        const { page } = await run(async (context) => await context.db.skillHistory.findMany({ where: { skillId } }));

        expect(skill?.currentVersion).toBe(2);
        expect(page.map((row: { version: number }) => row.version).toSorted((a: number, b: number) => a - b)).toEqual([1, 2]);
    });

    it("refuses when the skill changes between the re-read and the write", async () => {
        const { installId, skillId } = await installed();
        const generation = await run(
            async (context) => await context.runMutation(beginUpdate, { expectedGeneration: 1, installId, targetVersion: "1.1.0", userId: OWNER }),
        );

        // An edit from another shard that lands after the re-read: only `updatedAt` moves, so the hash checks still pass.
        interleaved.write = async (context) => {
            const { patch } = context.db;

            context.db.patch = async (...arguments_: unknown[]) => {
                if (arguments_[0] === "skills") {
                    context.db.patch = patch;
                    await context.db.patch("skills", skillId, { updatedAt: Date.now() + 1000 });
                }

                return await patch.apply(context.db, arguments_);
            };
        };

        await expect(
            run(
                async (context) =>
                    await context.runMutation(updateSkillChild, {
                        contentHash: await skillRowHash(REVISED),
                        description: REVISED.description,
                        entryKey: "skill:analyst",
                        generation,
                        installId,
                        instructions: REVISED.instructions,
                        name: REVISED.name,
                        pluginVersion: "1.1.0",
                        slug: REVISED.slug,
                        userId: OWNER,
                    }),
            ),
        ).rejects.toThrow("changed while it was updated");

        const skill = await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }));

        expect(skill).not.toMatchObject({ instructions: REVISED.instructions });
    });

    it("refuses the version write when an owner edit moved the version since the read", async () => {
        const { installId, skillId } = await installed();
        const generation = await run(
            async (context) => await context.runMutation(beginUpdate, { expectedGeneration: 1, installId, targetVersion: "1.1.0", userId: OWNER }),
        );

        // An owner edit from another shard lands between the content write and the version write, and saves revision 2.
        interleaved.write = async (context) => {
            const { patch } = context.db;

            context.db.patch = async (...arguments_: unknown[]) => {
                const [table, , value] = arguments_ as [string, unknown, Record<string, unknown>];

                if (table === "skills" && "currentVersion" in value) {
                    await patch.call(context.db, "skills", skillId, { currentVersion: 2 });
                }

                return await patch.apply(context.db, arguments_);
            };
        };

        await expect(
            run(
                async (context) =>
                    await context.runMutation(updateSkillChild, {
                        contentHash: await skillRowHash(REVISED),
                        description: REVISED.description,
                        entryKey: "skill:analyst",
                        generation,
                        installId,
                        instructions: REVISED.instructions,
                        name: REVISED.name,
                        pluginVersion: "1.1.0",
                        slug: REVISED.slug,
                        userId: OWNER,
                    }),
            ),
        ).rejects.toThrow("changed while it was updated");

        // The skill and its link are `.global()` (D1) rows, which the refusal cannot take back: the owner's edit that moved the version
        // stays (as a committed edit from another shard would), and so does the content write before the refused version write. The
        // shard's revision row does roll back, and the link stays pending, which is what repair reads as a half-done update.
        const skill = await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }));
        const { page } = await run(async (context) => await context.db.skillHistory.findMany({ where: { skillId } }));
        const links = await run(async (context) => await context.db.pluginItems.findMany({ where: { installId } }));

        expect(skill?.currentVersion).toBe(2);
        expect(skill).toMatchObject({ instructions: REVISED.instructions });
        expect(page.map((row: { instructions: string }) => row.instructions)).not.toContain(REVISED.instructions);
        expect(links.page.find((row: { entryKey: string }) => row.entryKey === "skill:analyst")).toMatchObject({ pendingHash: await skillRowHash(REVISED) });
    });

    it("numbers the revision from the row the version write is guarded against, so an edit and restore between the reads cannot reuse a number", async () => {
        const { installId, skillId } = await installed();
        const generation = await run(
            async (context) => await context.runMutation(beginUpdate, { expectedGeneration: 1, installId, targetVersion: "1.1.0", userId: OWNER }),
        );

        // An owner edit and its restore, from another shard, after the first read: the content is the installed one again, at version 3.
        interleaved.write = async (context) => {
            await context.db.patch("skills", skillId, { currentVersion: 3, updatedAt: Date.now() + 1000 });
        };

        await run(
            async (context) =>
                await context.runMutation(updateSkillChild, {
                    contentHash: await skillRowHash(REVISED),
                    description: REVISED.description,
                    entryKey: "skill:analyst",
                    generation,
                    installId,
                    instructions: REVISED.instructions,
                    name: REVISED.name,
                    pluginVersion: "1.1.0",
                    slug: REVISED.slug,
                    userId: OWNER,
                }),
        );

        const skill = await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }));
        const { page } = await run(async (context) => await context.db.skillHistory.findMany({ where: { skillId } }));
        const revision = page.find((row: { changeType: string }) => row.changeType === "plugin-update");

        expect(revision?.version).toBe(4);
        expect(skill?.currentVersion).toBe(4);
    });

    it("refuses to set a skill aside when a rename in the same millisecond lands after the fresh read", async () => {
        const { installId, skillId } = await installed();
        const generation = await run(
            async (context) => await context.runMutation(beginUpdate, { expectedGeneration: 1, installId, targetVersion: "1.1.0", userId: OWNER }),
        );

        // Only the slug changes: `updatedAt` stays as read, so a guard on it alone lets the write through.
        skillWrites.before = async (db) => {
            skillWrites.before = undefined;
            await db.patch("skills", skillId, { slug: "analyst-renamed" });
        };

        try {
            await expect(
                run(async (context) => await context.runMutation(setAsideChild, { entryKey: "skill:analyst", generation, installId, userId: OWNER })),
            ).rejects.toThrow("changed while it was set aside");
        } finally {
            skillWrites.before = undefined;
        }
    });

    it("removes an optional field the new version leaves out, in the same write", async () => {
        const { installId, skillId } = await installed();

        // The installed version carried a category: the skill and its link hold it, as the file the install was made from defined it.
        await run(async (context) => {
            const { page } = await context.db.pluginItems.findMany({ where: { installId } });

            await context.db.patch("skills", skillId, { category: "research" });
            await context.db.patch("pluginItems", page[0]._id, { contentHash: await skillRowHash({ ...ANALYST, category: "research" }) });
        });
        const generation = await run(
            async (context) => await context.runMutation(beginUpdate, { expectedGeneration: 1, installId, targetVersion: "1.1.0", userId: OWNER }),
        );

        await run(
            async (context) =>
                await context.runMutation(updateSkillChild, {
                    contentHash: await skillRowHash(REVISED),
                    description: REVISED.description,
                    entryKey: "skill:analyst",
                    generation,
                    installId,
                    instructions: REVISED.instructions,
                    name: REVISED.name,
                    pluginVersion: "1.1.0",
                    slug: REVISED.slug,
                    userId: OWNER,
                }),
        );

        const skill = await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }));

        expect(skill).toMatchObject({ instructions: REVISED.instructions });
        expect(skill).not.toHaveProperty("category");
    });

    it("writes the version before it settles the link, so a failed version write leaves the link pending", async () => {
        const { installId } = await installed();
        const generation = await run(
            async (context) => await context.runMutation(beginUpdate, { expectedGeneration: 1, installId, targetVersion: "1.1.0", userId: OWNER }),
        );

        skillWrites.pendingAtVersion = undefined;
        await run(
            async (context) =>
                await context.runMutation(updateSkillChild, {
                    contentHash: await skillRowHash(REVISED),
                    description: REVISED.description,
                    entryKey: "skill:analyst",
                    generation,
                    installId,
                    instructions: REVISED.instructions,
                    name: REVISED.name,
                    pluginVersion: "1.1.0",
                    slug: REVISED.slug,
                    userId: OWNER,
                }),
        );

        expect(skillWrites.pendingAtVersion).toBe(await skillRowHash(REVISED));
    });

    it("settles links that share an entry key one by one across calls, skipping none", async () => {
        const { installId } = await installed();
        const generation = await run(
            async (context) => await context.runMutation(beginUpdate, { expectedGeneration: 1, installId, targetVersion: "1.1.0", userId: OWNER }),
        );

        // Nothing makes an entry key unique on a link: twelve intents under one key, more than one call settles.
        for (let index = 0; index < 12; index += 1) {
            await run(
                async (context) =>
                    await context.runMutation(recordIntent, {
                        contentHash: "b".repeat(64),
                        entryKey: "skill:twin",
                        generation,
                        installId,
                        kind: "skill",
                        userId: OWNER,
                    }),
            );
        }

        let after: string | undefined;
        let afterId: string | undefined;

        for (;;) {
            const settled = await run(
                async (context) =>
                    await context.runMutation(failUpdate, {
                        after,
                        afterId,
                        contentHash: HASH,
                        createKeys: ["skill:twin"],
                        generation,
                        installId,
                        keepForRepair: false,
                        partial: false,
                    }),
            );

            if (settled.next === undefined) {
                break;
            }

            after = settled.next;
            afterId = settled.nextId;
        }

        const { page } = await run(async (context) => await context.db.pluginItems.findMany({ where: { installId } }));

        expect(page.map((row: { entryKey: string }) => row.entryKey)).toEqual(["skill:analyst"]);
    });

    it("rewrites nothing while the account is being deleted, so no history row is left behind its sweep", async () => {
        const { installId, skillId } = await installed();
        const generation = await run(
            async (context) => await context.runMutation(beginUpdate, { expectedGeneration: 1, installId, targetVersion: "1.1.0", userId: OWNER }),
        );

        await run(async (context) => await context.db.insert("accountMoves", { createdAt: Date.now(), kind: "erasing", userId: OWNER }));

        await expect(
            run(
                async (context) =>
                    await context.runMutation(updateSkillChild, {
                        contentHash: await skillRowHash(REVISED),
                        description: REVISED.description,
                        entryKey: "skill:analyst",
                        generation,
                        installId,
                        instructions: REVISED.instructions,
                        name: REVISED.name,
                        pluginVersion: "1.1.0",
                        slug: REVISED.slug,
                        userId: OWNER,
                    }),
            ),
        ).rejects.toThrow("being deleted");

        const skill = await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }));

        expect(skill).not.toMatchObject({ instructions: REVISED.instructions });
    });

    it("does not undo an edit or a share the owner made after the rewrite read the skill", async () => {
        for (const change of [{ instructions: "Changed by the owner." }, { visibility: "public" }]) {
            harness.close();
            harness = lunoraTest(schema as never);
            const { installId, skillId } = await installed();
            const generation = await run(
                async (context) => await context.runMutation(beginUpdate, { expectedGeneration: 1, installId, targetVersion: "1.1.0", userId: OWNER }),
            );

            interleaved.write = async (context) => {
                await context.db.patch("skills", skillId, change);
            };

            await expect(
                run(
                    async (context) =>
                        await context.runMutation(updateSkillChild, {
                            contentHash: await skillRowHash(REVISED),
                            description: REVISED.description,
                            entryKey: "skill:analyst",
                            generation,
                            installId,
                            instructions: REVISED.instructions,
                            name: REVISED.name,
                            pluginVersion: "1.1.0",
                            slug: REVISED.slug,
                            userId: OWNER,
                        }),
                ),
            ).rejects.toThrow("so it is kept as it is");

            interleaved.write = undefined;
        }
    });

    it("records a history revision and advances the version when a plugin update changes the instructions", async () => {
        const { installId, skillId } = await installed();
        const generation = await run(
            async (context) => await context.runMutation(beginUpdate, { expectedGeneration: 1, installId, targetVersion: "1.1.0", userId: OWNER }),
        );

        await run(
            async (context) =>
                await context.runMutation(updateSkillChild, {
                    contentHash: await skillRowHash(REVISED),
                    description: REVISED.description,
                    entryKey: "skill:analyst",
                    generation,
                    installId,
                    instructions: REVISED.instructions,
                    name: REVISED.name,
                    pluginVersion: "1.1.0",
                    slug: REVISED.slug,
                    userId: OWNER,
                }),
        );

        const history = await run(async (context) => {
            const { page } = await context.db.skillHistory.findMany({ where: { skillId } });

            return page;
        });
        const skill = await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }));

        expect(history.map((row: { instructions: string }) => row.instructions)).toContain(REVISED.instructions);
        expect(skill?.currentVersion).toBe(2);
    });

    it("refuses to rewrite a skill the person has edited, and leaves it as it is", async () => {
        const { installId, skillId } = await installed();

        await run(async (context) => await context.db.patch("skills", skillId, { instructions: "Changed by the owner." }));

        const generation = await run(
            async (context) => await context.runMutation(beginUpdate, { expectedGeneration: 1, installId, targetVersion: "1.1.0", userId: OWNER }),
        );

        await expect(
            run(
                async (context) =>
                    await context.runMutation(updateSkillChild, {
                        contentHash: await skillRowHash(REVISED),
                        description: REVISED.description,
                        entryKey: "skill:analyst",
                        generation,
                        installId,
                        instructions: REVISED.instructions,
                        name: REVISED.name,
                        pluginVersion: "1.1.0",
                        slug: REVISED.slug,
                        userId: OWNER,
                    }),
            ),
        ).rejects.toThrow("was edited");

        const skill = await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }));

        expect(skill).toMatchObject({ instructions: "Changed by the owner." });
    });

    it("refuses a planned slug that is reserved, and writes nothing to the skill or its link", async () => {
        const { installId, skillId } = await installed();
        const generation = await run(
            async (context) => await context.runMutation(beginUpdate, { expectedGeneration: 1, installId, targetVersion: "1.1.0", userId: OWNER }),
        );

        await expect(
            run(
                async (context) =>
                    await context.runMutation(updateSkillChild, {
                        contentHash: await skillRowHash({ ...REVISED, slug: "clear" }),
                        description: REVISED.description,
                        entryKey: "skill:analyst",
                        generation,
                        installId,
                        instructions: REVISED.instructions,
                        name: REVISED.name,
                        pluginVersion: "1.1.0",
                        slug: "clear",
                        userId: OWNER,
                    }),
            ),
        ).rejects.toThrow("reserved");

        const skill = await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }));
        const { page: links } = await run(async (context) => await context.db.pluginItems.findMany({ where: { installId } }));
        const link = links[0];

        expect(skill).toMatchObject({ slug: "analyst" });
        // An unset pending hash and an empty one both mean "no update in progress".
        expect(link?.pendingHash ?? "").toBe("");
    });

    it("refuses a planned slug that another skill of the person holds by the time the update writes", async () => {
        const { installId, skillId } = await installed();

        // A skill another request created after the preview read the person's slugs.
        await run(
            async (context) =>
                await context.runMutation(createPluginSkill, {
                    ...ANALYST,
                    isPremium: true,
                    name: "Taken",
                    plan: "premium",
                    pluginInstallId: installId,
                    pluginMarker: markerFor(installId, "skill:other"),
                    slug: "taken",
                    source: { type: "plugin" as const, version: "1.0.0" },
                    userId: OWNER,
                }),
        );

        const generation = await run(
            async (context) => await context.runMutation(beginUpdate, { expectedGeneration: 1, installId, targetVersion: "1.1.0", userId: OWNER }),
        );

        await expect(
            run(
                async (context) =>
                    await context.runMutation(updateSkillChild, {
                        contentHash: await skillRowHash({ ...REVISED, slug: "taken" }),
                        description: REVISED.description,
                        entryKey: "skill:analyst",
                        generation,
                        installId,
                        instructions: REVISED.instructions,
                        name: REVISED.name,
                        pluginVersion: "1.1.0",
                        slug: "taken",
                        userId: OWNER,
                    }),
            ),
        ).rejects.toThrow("already exists");

        const skill = await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }));

        expect(skill).toMatchObject({ slug: "analyst" });
    });

    it("removes a field the new version drops, so the row matches the hash the link records", async () => {
        const { installId, skillId } = await installed();

        await run(async (context) => await context.db.patch("skills", skillId, { tags: ["old"] }));

        const tagged = await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }));

        await run(async (context) => {
            const { page } = await context.db.pluginItems.findMany({ where: { installId } });
            const [link] = page;

            await context.db.patch("pluginItems", link._id, { contentHash: await skillRowHash(tagged) });
        });

        const generation = await run(
            async (context) => await context.runMutation(beginUpdate, { expectedGeneration: 1, installId, targetVersion: "1.1.0", userId: OWNER }),
        );

        await run(
            async (context) =>
                await context.runMutation(updateSkillChild, {
                    contentHash: await skillRowHash(ANALYST),
                    description: ANALYST.description,
                    entryKey: "skill:analyst",
                    generation,
                    installId,
                    instructions: ANALYST.instructions,
                    name: ANALYST.name,
                    pluginVersion: "1.1.0",
                    slug: ANALYST.slug,
                    userId: OWNER,
                }),
        );

        const skill = await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }));
        const link = await run(async (context) => {
            const { page } = await context.db.pluginItems.findMany({ where: { installId } });

            return page[0];
        });

        expect(skill?.tags).toBeUndefined();
        expect(await skillRowHash(skill)).toBe(link.contentHash);
    });

    it("failUpdate returns the install to installed at its old version and drops intents left by a rolled-back create", async () => {
        const { installId } = await installed();
        const generation = await run(
            async (context) => await context.runMutation(beginUpdate, { expectedGeneration: 1, installId, targetVersion: "1.1.0", userId: OWNER }),
        );

        await run(
            async (context) =>
                await context.db.insert("pluginItems", {
                    contentHash: HASH,
                    createdAt: Date.now(),
                    entryKey: "skill:new",
                    installId,
                    kind: "skill",
                    state: "intent",
                    userId: OWNER,
                }),
        );
        await run(
            async (context) =>
                await context.runMutation(failUpdate, {
                    contentHash: HASH,
                    createKeys: ["skill:new"],
                    generation,
                    installId,
                    keepForRepair: false,
                    partial: false,
                }),
        );

        const install = await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: installId } }));
        const links = await run(async (context) => {
            const { page } = await context.db.pluginItems.findMany({ where: { installId } });

            return page;
        });

        expect(install).toMatchObject({ status: "installed", version: "1.0.0" });
        expect(links.map((row: { entryKey: string }) => row.entryKey)).toStrictEqual(["skill:analyst"]);
    });

    /** A rewrite that stopped after its pending hash and its content patch, before the link settled and with no history row. */
    const stoppedRewrite = async (instructions: string) => {
        const { installId, skillId } = await installed();
        const generation = await run(
            async (context) => await context.runMutation(beginUpdate, { expectedGeneration: 1, installId, targetVersion: "1.1.0", userId: OWNER }),
        );
        const link = await run(async (context) => await context.db.pluginItems.findFirst({ where: { installId } }));

        await run(async (context) => await context.db.patch("pluginItems", link._id, { pendingHash: await skillRowHash(REVISED) }));
        await run(async (context) => await context.db.patch("skills", skillId, { instructions }));

        const fail = async () =>
            await run(
                async (context) =>
                    await context.runMutation(failUpdate, { contentHash: HASH, createKeys: [], generation, installId, keepForRepair: false, partial: false }),
            );

        return { fail, installId, link, skillId };
    };

    it("failUpdate clears a stale pending hash when the person edited the child after the update stopped, keeping the installed hash", async () => {
        const { fail, link, skillId } = await stoppedRewrite("Edited by hand.");

        await fail();

        const after = await run(async (context) => await context.db.pluginItems.findFirst({ where: { _id: link._id } }));
        const skill = await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }));

        expect(after).toMatchObject({ contentHash: link.contentHash, pendingHash: "" });
        expect(await skillRowHash(skill)).not.toBe(after.contentHash);
    });

    it("failUpdate puts back the history row of a rewrite whose content stayed live, as it adopts the new content", async () => {
        const { fail, link, skillId } = await stoppedRewrite(REVISED.instructions);

        await fail();

        const after = await run(async (context) => await context.db.pluginItems.findFirst({ where: { _id: link._id } }));
        const skill = await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }));
        const { page } = await run(async (context) => await context.db.skillHistory.findMany({ where: { skillId } }));
        const newest = page.toSorted((a: { version: number }, b: { version: number }) => b.version - a.version)[0];

        expect(after).toMatchObject({ contentHash: await skillRowHash(REVISED), pendingHash: "" });
        expect(newest).toMatchObject({ changeType: "plugin-update", instructions: REVISED.instructions });
        expect(skill.currentVersion).toBe(newest.version);
    });

    it("failUpdate does not record an edit the owner made right after the content matched as the plugin's revision", async () => {
        const { fail, skillId } = await stoppedRewrite(REVISED.instructions);

        afterLiveHash.write = async () => {
            await run(async (context) => await context.db.patch("skills", skillId, { instructions: "Edited by hand.", updatedAt: Date.now() + 5 }));
        };

        try {
            await fail().catch(() => undefined);
        } finally {
            afterLiveHash.write = undefined;
        }

        const { page } = await run(async (context) => await context.db.skillHistory.findMany({ where: { skillId } }));

        expect(page.some((row: { instructions: string }) => row.instructions === "Edited by hand.")).toBe(false);
    });

    it("failUpdate never clears a partial mark an earlier update left", async () => {
        const { installId } = await installed();
        const generation = await run(
            async (context) => await context.runMutation(beginUpdate, { expectedGeneration: 1, installId, targetVersion: "1.1.0", userId: OWNER }),
        );

        await run(async (context) => await context.db.patch("pluginInstalls", installId, { partial: true }));
        await run(
            async (context) =>
                await context.runMutation(failUpdate, { contentHash: HASH, createKeys: [], generation, installId, keepForRepair: false, partial: false }),
        );

        expect(await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: installId } }))).toMatchObject({
            partial: true,
            status: "installed",
        });
    });

    it("failUpdate keeps the install for repair with the new file's hash when children were left behind", async () => {
        const { installId } = await installed();
        const generation = await run(
            async (context) => await context.runMutation(beginUpdate, { expectedGeneration: 1, installId, targetVersion: "1.1.0", userId: OWNER }),
        );

        await run(
            async (context) =>
                await context.runMutation(failUpdate, { contentHash: HASH, createKeys: [], generation, installId, keepForRepair: true, partial: false }),
        );

        expect(await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: installId } }))).toMatchObject({
            contentHash: HASH,
            status: "needs-repair",
            version: "1.0.0",
        });
    });

    it("failUpdate drops the link of a new child the rollback removed, so the next update plans it as a create", async () => {
        const { installId } = await installed();
        const generation = await run(
            async (context) => await context.runMutation(beginUpdate, { expectedGeneration: 1, installId, targetVersion: "1.1.0", userId: OWNER }),
        );
        const CRITIC = { description: "Critic", instructions: "Critique.", name: "Critic", slug: "critic" };

        const intentId = await run(
            async (context) =>
                await context.runMutation(recordIntent, {
                    contentHash: await skillRowHash(CRITIC),
                    entryKey: "skill:critic",
                    generation,
                    installId,
                    kind: "skill",
                    userId: OWNER,
                }),
        );
        const criticId = await run(
            async (context) =>
                await context.runMutation(createPluginSkill, {
                    ...CRITIC,
                    isPremium: true,
                    plan: "premium",
                    pluginInstallId: installId,
                    pluginMarker: markerFor(installId, "skill:critic"),
                    source: { type: "plugin" as const, version: "1.1.0" },
                    userId: OWNER,
                }),
        );

        await run(async (context) => await context.runMutation(recordCreated, { generation, installId, intentId, itemId: criticId }));
        // The rollback of a later failed create removes the child but cannot touch its link.
        await run(async (context) => await context.db.delete("skills", criticId));
        await run(
            async (context) =>
                await context.runMutation(failUpdate, {
                    contentHash: HASH,
                    createKeys: ["skill:critic"],
                    generation,
                    installId,
                    keepForRepair: false,
                    partial: false,
                }),
        );

        const keys = await run(async (context) => {
            const { page } = await context.db.pluginItems.findMany({ where: { installId } });

            return page.map((row: { entryKey: string }) => row.entryKey);
        });
        const preview = await run(async (context) => await context.runQuery(loadInstalledForUpdate, { pluginSlug: SLUG, userId: OWNER }));

        expect(keys).toStrictEqual(["skill:analyst"]);
        expect(
            diffUpdate(preview.children, [
                { contentHash: await skillRowHash(ANALYST), entryKey: "skill:analyst", kind: "skill" },
                { contentHash: await skillRowHash(CRITIC), entryKey: "skill:critic", kind: "skill" },
            ]),
        ).toContainEqual({ action: "create", entryKey: "skill:critic" });
    });

    it("refuses every step once the lease has expired, and a sharded write once less than a minute is left", async () => {
        const { installId } = await installed();
        const generation = await run(
            async (context) => await context.runMutation(beginUpdate, { expectedGeneration: 1, installId, targetVersion: "1.1.0", userId: OWNER }),
        );
        const remove = async () =>
            await run(async (context) => await context.runMutation(removeChild, { entryKey: "skill:analyst", generation, installId, userId: OWNER }));

        await run(async (context) => await context.db.patch("pluginInstalls", installId, { leaseUntil: Date.now() + 30_000 }));
        await expect(remove()).rejects.toThrow("STALE_LEASE");

        await run(async (context) => await context.db.patch("pluginInstalls", installId, { leaseUntil: Date.now() - 1 }));
        await expect(
            run(async (context) => await context.runMutation(finishUpdate, { contentHash: HASH, generation, installId, partial: false, version: "1.1.0" })),
        ).rejects.toThrow("STALE_LEASE");
    });

    it("refuses to begin an update planned from an older read of the install", async () => {
        const { installId } = await installed();

        await expect(
            run(async (context) => await context.runMutation(beginUpdate, { expectedGeneration: 0, installId, targetVersion: "1.1.0", userId: OWNER })),
        ).rejects.toThrow("Preview it again");
    });

    it("an install-row write is conditional on the generation held: a takeover between the read and the write makes it STALE_LEASE", async () => {
        const { installId } = await installed();
        const generation = await run(
            async (context) => await context.runMutation(beginUpdate, { expectedGeneration: 1, installId, targetVersion: "1.1.0", userId: OWNER }),
        );

        // A repair takes over; the caller still holds the generation it read earlier.
        await run(async (context) => await context.db.patch("pluginInstalls", installId, { generation: generation + 1, status: "needs-repair" }));
        await expect(run(async (context) => await patchInstallIf(context, installId, generation, { status: "installed" }))).rejects.toThrow("STALE_LEASE");

        expect(await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: installId } }))).toMatchObject({
            generation: generation + 1,
            status: "needs-repair",
        });
    });

    it("failUpdate settles a large bundle's links a few a call, and releases the install only on the last call", async () => {
        const { installId } = await installed();
        const generation = await run(
            async (context) => await context.runMutation(beginUpdate, { expectedGeneration: 1, installId, targetVersion: "1.1.0", userId: OWNER }),
        );
        const keys = Array.from({ length: 12 }, (_, index) => `skill:big-${String(index).padStart(2, "0")}`);

        for (const entryKey of keys) {
            await run(
                async (context) =>
                    await context.runMutation(recordIntent, { contentHash: "b".repeat(64), entryKey, generation, installId, kind: "skill", userId: OWNER }),
            );
        }

        let after: string | undefined;
        let calls = 0;

        for (;;) {
            const settled = await run(
                async (context) =>
                    await context.runMutation(failUpdate, {
                        after,
                        contentHash: HASH,
                        createKeys: keys,
                        generation,
                        installId,
                        keepForRepair: false,
                        partial: false,
                    }),
            );

            calls += 1;

            if (settled.next === undefined) {
                break;
            }

            // Still the update's: no other action may take it while the cleanup is under way.
            expect(await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: installId } }))).toMatchObject({
                status: "updating",
            });
            after = settled.next;
        }

        // 13 links, five a call.
        expect(calls).toBe(3);
        expect(await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: installId } }))).toMatchObject({ status: "installed" });

        const { page } = await run(async (context) => await context.db.pluginItems.findMany({ where: { installId } }));

        expect(page.map((row: { entryKey: string }) => row.entryKey)).toEqual(["skill:analyst"]);
    });

    it("failUpdate removes only the links of its own attempt, not an intent for a key it did not create", async () => {
        const { installId } = await installed();
        const generation = await run(
            async (context) => await context.runMutation(beginUpdate, { expectedGeneration: 1, installId, targetVersion: "1.1.0", userId: OWNER }),
        );

        for (const entryKey of ["skill:new", "skill:other"]) {
            await run(
                async (context) =>
                    await context.db.insert("pluginItems", {
                        contentHash: HASH,
                        createdAt: Date.now(),
                        entryKey,
                        installId,
                        kind: "skill",
                        state: "intent",
                        userId: OWNER,
                    }),
            );
        }

        await run(
            async (context) =>
                await context.runMutation(failUpdate, {
                    contentHash: HASH,
                    createKeys: ["skill:new"],
                    generation,
                    installId,
                    keepForRepair: false,
                    partial: false,
                }),
        );

        const links = await run(async (context) => {
            const { page } = await context.db.pluginItems.findMany({ where: { installId } });

            return page.map((row: { entryKey: string }) => row.entryKey).toSorted((a: string, b: string) => a.localeCompare(b));
        });

        expect(links).toStrictEqual(["skill:analyst", "skill:other"]);
    });

    it("finishing an install kept for repair makes its target the version in one conditional write, and keeps the generation", async () => {
        const { installId } = await installed();
        const generation = await run(
            async (context) => await context.runMutation(beginUpdate, { expectedGeneration: 1, installId, targetVersion: "1.1.0", userId: OWNER }),
        );

        await run(
            async (context) =>
                await context.runMutation(failUpdate, { contentHash: HASH, createKeys: [], generation, installId, keepForRepair: true, partial: false }),
        );
        await run(async (context) => await context.runMutation(finishInstall, { generation, installId }));

        expect(await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: installId } }))).toMatchObject({
            generation,
            status: "installed",
            targetVersion: "1.1.0",
            version: "1.1.0",
        });
    });

    it("a conditional install write names the status too: a row that went to needs-repair is not written", async () => {
        const { installId } = await installed();

        await run(async (context) => await context.db.patch("pluginInstalls", installId, { status: "needs-repair" }));
        await expect(run(async (context) => await patchInstallIf(context, installId, 1, { status: "updating" }, undefined, "installed"))).rejects.toThrow(
            "STALE_LEASE",
        );
    });

    it("does not rewrite a skill that was made public after install, and keeps it linked so a later update does not create it again", async () => {
        const { installId, skillId } = await installed();

        await run(async (context) => await context.db.patch("skills", skillId, { visibility: "public" }));

        const generation = await run(
            async (context) => await context.runMutation(beginUpdate, { expectedGeneration: 1, installId, targetVersion: "1.1.0", userId: OWNER }),
        );
        const rewritten = await run(
            async (context) =>
                await context.runMutation(updateSkillChild, {
                    contentHash: await skillRowHash(REVISED),
                    description: REVISED.description,
                    entryKey: "skill:analyst",
                    generation,
                    installId,
                    instructions: REVISED.instructions,
                    name: REVISED.name,
                    pluginVersion: "1.1.0",
                    slug: REVISED.slug,
                    userId: OWNER,
                }),
        );

        expect(rewritten).toBe(false);
        expect(await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }))).toMatchObject({
            instructions: ANALYST.instructions,
            pluginInstallId: installId,
        });
        const links = await run(async (context) => {
            const { page } = await context.db.pluginItems.findMany({ where: { installId } });

            return page;
        });

        expect(links).toMatchObject([{ entryKey: "skill:analyst", state: "created" }]);
    });

    it("failUpdate adopts a child whose row was written before its link, and marks the install partial", async () => {
        const { installId, skillId } = await installed();
        const generation = await run(
            async (context) => await context.runMutation(beginUpdate, { expectedGeneration: 1, installId, targetVersion: "1.1.0", userId: OWNER }),
        );
        const link = await run(async (context) => {
            const { page } = await context.db.pluginItems.findMany({ where: { installId } });

            return page[0];
        });

        // updateSkillChild stopped after the row patch and before the link patch.
        await run(async (context) => await context.db.patch("pluginItems", link._id, { pendingHash: await skillRowHash(REVISED) }));
        await run(async (context) => await context.db.patch("skills", skillId, { instructions: REVISED.instructions }));
        await run(
            async (context) =>
                await context.runMutation(failUpdate, { contentHash: HASH, createKeys: [], generation, installId, keepForRepair: false, partial: false }),
        );

        expect(await run(async (context) => await context.db.pluginItems.findFirst({ where: { _id: link._id } }))).toMatchObject({
            contentHash: await skillRowHash(REVISED),
            pendingHash: "",
        });
        expect(await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: installId } }))).toMatchObject({
            partial: true,
            status: "installed",
        });
    });

    it("finishUpdate records that a step was skipped, and a complete update clears it", async () => {
        const { installId } = await installed();
        const first = await run(
            async (context) => await context.runMutation(beginUpdate, { expectedGeneration: 1, installId, targetVersion: "1.1.0", userId: OWNER }),
        );

        await run(
            async (context) => await context.runMutation(finishUpdate, { contentHash: HASH, generation: first, installId, partial: true, version: "1.1.0" }),
        );
        expect(await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: installId } }))).toMatchObject({ partial: true });

        const second = await run(
            async (context) => await context.runMutation(beginUpdate, { expectedGeneration: first, installId, targetVersion: "1.2.0", userId: OWNER }),
        );

        await run(
            async (context) => await context.runMutation(finishUpdate, { contentHash: HASH, generation: second, installId, partial: false, version: "1.2.0" }),
        );
        expect(await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: installId } }))).toMatchObject({ partial: false });
    });

    it("finishUpdate releases the lease, so a merge does not wait on a finished update", async () => {
        const { installId } = await installed();
        const generation = await run(
            async (context) => await context.runMutation(beginUpdate, { expectedGeneration: 1, installId, targetVersion: "1.1.0", userId: OWNER }),
        );

        await run(async (context) => await context.runMutation(finishUpdate, { contentHash: HASH, generation, installId, partial: false, version: "1.1.0" }));

        const row = await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: installId } }));

        expect(row.status).toBe("installed");
        expect(row.leaseUntil).toBeLessThanOrEqual(Date.now());
    });
});
