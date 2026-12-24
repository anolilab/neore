import { lunoraTest } from "@lunora/testing";
import { env } from "cloudflare:workers";
import { LunoraError } from "lunorash/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { deleteAllForThreadIdAsync } from "../agent/threads";
import { createPluginGroupChat } from "../chat/group/functions";
import schema from "../schema";
import { createPluginSkill } from "../skills/create-skill";
import { purgeSkillHistory } from "../skills/functions";
import { skillRowHash } from "./entry-hash";
import { createInstallRow, finishInstall, recordCreated, recordIntent } from "./install-steps";
import { ROOT_SHARD_KEY, runInShard } from "../lib/shard-context";
import { markerFor } from "./logic";
import { claimGroupForDelete, finishUninstallRows, SKILLS_PER_CALL, UNINSTALL_BLOCKED_CODE, uninstallRows } from "./uninstall";

const OWNER = "owner-a";
const SLUG = "daily-brief";
const HASH = "a".repeat(64);
const ANALYST = { description: "Analyst", instructions: "Analyse.", name: "Analyst", slug: "analyst" };

describe("uninstall", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(async () => {
        // The registry is lazy: a function is registered only once its module has been evaluated.
        const { loadAllFunctions } = await import("../_generated/functions");

        await loadAllFunctions();
        harness = lunoraTest(schema as never);
    });

    afterEach(() => {
        harness.close();
    });

    const run = async <T>(function_: (context: any) => Promise<T>): Promise<T> => await harness.run(async (context: any) => await function_(context));

    /** An installed plugin with one skill child, created and linked as the install does it. */
    const installed = async () => {
        const first = await run(
            async (context) => await context.runMutation(createInstallRow, { contentHash: "a".repeat(64), pluginSlug: SLUG, userId: OWNER, version: "1.0.0" }),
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

    it("removes an unedited skill, its links, and the install", async () => {
        const { installId, skillId } = await installed();

        expect(await run(async (context) => await context.db.skillHistory.findFirst({ where: { skillId } }))).not.toBeNull();

        const result = await run(async (context) => {
            const begun = await uninstallRows(context, OWNER, SLUG);

            const finished = await finishUninstallRows(context, begun.installId, begun.generation, { pendingSkills: begun.pendingSkills });
            // The links, then the slot and the install, go in calls of their own, after the skills.
            const links = await finishUninstallRows(context, begun.installId, begun.generation, { pendingSkills: [], settled: true });
            const last = await finishUninstallRows(context, begun.installId, begun.generation, { pendingSkills: [], settled: true });

            expect([finished.hasMore, links.hasMore, last.hasMore]).toEqual([true, true, false]);

            return { kept: begun.kept, removed: finished.removed };
        });

        expect(result.kept).toEqual([]);
        expect(result.removed).toBe(1);

        const skill = await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }));
        const { page: links } = await run(async (context) => await context.db.pluginItems.findMany({ where: { installId } }));
        const install = await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: installId } }));

        const { page: slots } = await run(async (context) => await context.db.pluginInstallSlots.findMany({}));

        expect(skill).toBeNull();
        await run(async (context) => await context.runMutation(purgeSkillHistory, { skillId }));
        expect(await run(async (context) => await context.db.skillHistory.findFirst({ where: { skillId } }))).toBeNull();
        expect(links).toHaveLength(0);
        expect(install).toBeNull();
        expect(slots).toHaveLength(0);
    });

    it("reads no skill history in its finish call and leaves the revisions to the purge job", async () => {
        const { skillId } = await installed();

        const readTables = await run(async (context) => {
            const begun = await uninstallRows(context, OWNER, SLUG);
            const tables: string[] = [];
            const { query } = context.db;

            context.db.query = (table: string) => {
                tables.push(table);

                return query.call(context.db, table);
            };

            const finished = await finishUninstallRows(context, begun.installId, begun.generation, { pendingSkills: begun.pendingSkills });

            context.db.query = query;
            expect(finished.removed).toBe(1);

            return tables;
        });

        expect(readTables).not.toContain("skillHistory");
        expect(await run(async (context) => await context.db.skillHistory.findFirst({ where: { skillId } }))).not.toBeNull();

        await run(async (context) => await context.runMutation(purgeSkillHistory, { skillId }));
        expect(await run(async (context) => await context.db.skillHistory.findFirst({ where: { skillId } }))).toBeNull();
    });

    it("keeps an edited skill, detached so that no later sweep finds it", async () => {
        const { installId, skillId } = await installed();

        await run(async (context) => await context.db.patch("skills", skillId, { instructions: "Changed by the owner." }));

        const result = await run(async (context) => {
            const begun = await uninstallRows(context, OWNER, SLUG);

            await finishUninstallRows(context, begun.installId, begun.generation);

            return { kept: begun.kept, removed: begun.removed };
        });

        expect(result.kept).toEqual(["Analyst"]);

        const skill = await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }));

        expect(skill).toMatchObject({ instructions: "Changed by the owner.", pluginInstallId: "", pluginMarker: "" });
        const { page: attached } = await run(async (context) => await context.db.skills.findMany({ where: { pluginInstallId: installId } }));

        expect(attached).toHaveLength(0);
    });

    it("refuses on the root shard, where the owner's group chats and skills cannot be seen", async () => {
        await installed();

        await expect(runInShard(ROOT_SHARD_KEY, async () => await run(async (context) => await uninstallRows(context, OWNER, SLUG)))).rejects.toThrow(
            "must run on the owner's shard",
        );
    });

    it("reports a skill that something else detached after the begin step as kept", async () => {
        const { skillId } = await installed();

        const finished = await run(async (context) => {
            const begun = await uninstallRows(context, OWNER, SLUG);

            // A repair that ran meanwhile dropped it: marker and install id cleared, the skill kept.
            await context.db.patch("skills", skillId, { pluginInstallId: "", pluginMarker: "" });

            return await finishUninstallRows(context, begun.installId, begun.generation, { pendingSkills: begun.pendingSkills });
        });

        expect(finished.kept).toEqual(["Analyst"]);
        expect(await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }))).not.toBeNull();
    });

    it("runs on the root shard where development collapses every user onto it", async () => {
        await installed();
        // The guard reads the Worker's own `env` (the test stub of `cloudflare:workers`), where development sets these.
        const workerEnv = env as Record<string, unknown>;

        Object.assign(workerEnv, { ENVIRONMENT: "development", SHARD_ROUTING: "off" });

        try {
            const begun = await runInShard(ROOT_SHARD_KEY, async () => await run(async (context) => await uninstallRows(context, OWNER, SLUG)));

            expect(begun.pendingSkills).toHaveLength(1);
        } finally {
            delete workerEnv.ENVIRONMENT;
            delete workerEnv.SHARD_ROUTING;
        }
    });

    it("keeps a skill shared beyond its owner, because another person's group chat may use it", async () => {
        const { installId, skillId } = await installed();

        await run(async (context) => await context.db.patch("skills", skillId, { visibility: "public" }));

        const begun = await run(async (context) => await uninstallRows(context, OWNER, SLUG));

        expect(begun.kept).toEqual(["Analyst"]);
        expect(begun.removed).toBe(0);
        expect(await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }))).toMatchObject({
            pluginInstallId: "",
            pluginMarker: "",
        });
        expect(installId).toBe(begun.installId);
    });

    it("refuses to run on a shard that is not the owner's, before it changes anything", async () => {
        const { installId } = await installed();

        await expect(runInShard("someone-else", async () => await run(async (context) => await uninstallRows(context, OWNER, SLUG)))).rejects.toThrow(
            "owner's shard",
        );
        expect(await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: installId } }))).toMatchObject({ status: "installed" });
    });

    it("refuses an uninstall of a plugin the person does not have", async () => {
        await expect(run(async (context) => await uninstallRows(context, OWNER, "nothing"))).rejects.toThrow("not installed");
    });
    it("returns the plugin's own empty group chat for deletion, and does not treat it as blocking", async () => {
        const first = await run(
            async (context) => await context.runMutation(createInstallRow, { contentHash: HASH, pluginSlug: SLUG, userId: OWNER, version: "1.0.0" }),
        );
        const { installId } = first;

        await run(async (context) => await context.runMutation(finishInstall, { generation: first.generation, installId }));
        const skillIds: string[] = [];

        for (const slug of ["analyst", "critic"]) {
            skillIds.push(
                await run(
                    async (context) =>
                        await context.runMutation(createPluginSkill, {
                            description: slug,
                            instructions: `Be ${slug}.`,
                            isPremium: true,
                            name: slug,
                            plan: "premium",
                            pluginInstallId: installId,
                            pluginMarker: markerFor(installId, `skill:${slug}`),
                            slug,
                            source: { type: "plugin" as const, version: "1.0.0" },
                            userId: OWNER,
                        }),
                ),
            );
        }

        const { threadId } = await run(
            async (context) =>
                await context.runMutation(createPluginGroupChat, {
                    mode: "round-robin",
                    model: "claude-haiku-5-5",
                    plan: "premium",
                    pluginInstallId: installId,
                    pluginMarker: markerFor(installId, "group:panel"),
                    skillIds,
                    title: "Panel",
                    userId: OWNER,
                }),
        );

        const begun = await run(async (context) => await uninstallRows(context, OWNER, SLUG));

        expect(begun.groups).toEqual([threadId]);
    });

    it("refuses when the plugin's own group chat has messages, before anything is swept", async () => {
        const { installId, skillId } = await installed();
        const otherSkillId = await run(
            async (context) =>
                await context.runMutation(createPluginSkill, {
                    description: "Critic",
                    instructions: "Critique.",
                    isPremium: true,
                    name: "Critic",
                    plan: "premium",
                    pluginInstallId: installId,
                    pluginMarker: markerFor(installId, "skill:critic"),
                    slug: "critic",
                    source: { type: "plugin" as const, version: "1.0.0" },
                    userId: OWNER,
                }),
        );
        const { threadId } = await run(
            async (context) =>
                await context.runMutation(createPluginGroupChat, {
                    mode: "round-robin",
                    model: "claude-haiku-5-5",
                    plan: "premium",
                    pluginInstallId: installId,
                    pluginMarker: markerFor(installId, "group:panel"),
                    skillIds: [skillId, otherSkillId],
                    title: "Panel",
                    userId: OWNER,
                }),
        );

        await run(async (context) => {
            await context.db.insert("messages", {
                message: { content: "hello", role: "user" },
                order: 0,
                status: "success",
                stepOrder: 0,
                text: "hello",
                threadId,
                tool: false,
                userId: OWNER,
            });
        });

        const refusal = await run(async (context) => await uninstallRows(context, OWNER, SLUG)).catch((error: unknown) => error);

        expect(refusal).toBeInstanceOf(LunoraError);
        expect((refusal as LunoraError).message).toContain("has messages");
        // The client links to the blocking group chat: its thread id is in the error data, not only its title in the message.
        expect((refusal as LunoraError).data).toMatchObject({ code: UNINSTALL_BLOCKED_CODE, reason: "has-messages", threadId });

        const install = await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: installId } }));

        expect(install).toMatchObject({ generation: 1, status: "installed" });
        expect(await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }))).not.toBeNull();
    });

    it("lets a retry keep a group that gained a message after the first step", async () => {
        const { installId, skillId } = await installed();
        const otherSkillId = await run(
            async (context) =>
                await context.runMutation(createPluginSkill, {
                    description: "Critic",
                    instructions: "Critique.",
                    isPremium: true,
                    name: "Critic",
                    plan: "premium",
                    pluginInstallId: installId,
                    pluginMarker: markerFor(installId, "skill:critic"),
                    slug: "critic",
                    source: { type: "plugin" as const, version: "1.0.0" },
                    userId: OWNER,
                }),
        );
        const { threadId } = await run(
            async (context) =>
                await context.runMutation(createPluginGroupChat, {
                    mode: "round-robin",
                    model: "claude-haiku-5-5",
                    plan: "premium",
                    pluginInstallId: installId,
                    pluginMarker: markerFor(installId, "group:panel"),
                    skillIds: [skillId, otherSkillId],
                    title: "Panel",
                    userId: OWNER,
                }),
        );

        const first = await run(async (context) => await uninstallRows(context, OWNER, SLUG));

        expect(first.groups).toEqual([threadId]);

        await run(async (context) => {
            await context.db.insert("messages", {
                message: { content: "hello", role: "user" },
                order: 0,
                status: "success",
                stepOrder: 0,
                text: "hello",
                threadId,
                tool: false,
                userId: OWNER,
            });
            // The first action died: its lease lapsed.
            await context.db.patch("pluginInstalls", installId, { leaseUntil: 1 });
        });

        const retry = await run(async (context) => await uninstallRows(context, OWNER, SLUG));

        expect(retry.groups).toEqual([threadId]);
        expect(await run(async (context) => await claimGroupForDelete(context, installId, retry.generation, threadId))).toBe(false);
        expect(await run(async (context) => await context.db.threads.findFirst({ where: { _id: threadId } }))).toMatchObject({ pluginInstallId: "" });
    });

    it("still refuses when someone else's group chat uses a skill of the plugin", async () => {
        const { skillId } = await installed();

        const otherThreadId = await run(
            async (context) =>
                await context.db.insert("threads", {
                    groupChat: {
                        mode: "round-robin",
                        participants: [{ addedAt: Date.now(), skillId }],
                    },
                    status: "active",
                    title: "Someone else's panel",
                    userId: OWNER,
                }),
        );

        const refusal = await run(async (context) => await uninstallRows(context, OWNER, SLUG)).catch((error: unknown) => error);

        expect((refusal as LunoraError).message).toContain("uses a skill of this plugin");
        expect((refusal as LunoraError).data).toMatchObject({ code: UNINSTALL_BLOCKED_CODE, reason: "uses-skill", threadId: otherThreadId });
    });

    it("lets a retry go on when another group chat took up a skill of the plugin after the first step", async () => {
        const { installId, skillId } = await installed();

        await run(async (context) => await uninstallRows(context, OWNER, SLUG));
        await run(async (context) => {
            await context.db.insert("threads", {
                groupChat: { mode: "round-robin", participants: [{ addedAt: Date.now(), skillId }] },
                status: "active",
                title: "Someone else's panel",
                userId: OWNER,
            });
            // The first action died: its lease lapsed.
            await context.db.patch("pluginInstalls", installId, { leaseUntil: 1 });
        });

        const retry = await run(async (context) => await uninstallRows(context, OWNER, SLUG));

        expect(retry.installId).toBe(installId);
    });

    it("keeps a group that got a message after the begin check, and detaches it rather than deleting it", async () => {
        const { installId, skillId } = await installed();
        const secondSkillId = await run(
            async (context) =>
                await context.runMutation(createPluginSkill, {
                    description: "Critic",
                    instructions: "Critique.",
                    isPremium: true,
                    name: "Critic",
                    plan: "premium",
                    pluginInstallId: installId,
                    pluginMarker: markerFor(installId, "skill:critic"),
                    slug: "critic",
                    source: { type: "plugin" as const, version: "1.0.0" },
                    userId: OWNER,
                }),
        );
        const { threadId } = await run(
            async (context) =>
                await context.runMutation(createPluginGroupChat, {
                    mode: "round-robin",
                    model: "claude-haiku-5-5",
                    plan: "premium",
                    pluginInstallId: installId,
                    pluginMarker: markerFor(installId, "group:late"),
                    skillIds: [skillId, secondSkillId],
                    title: "Late panel",
                    userId: OWNER,
                }),
        );
        const begun = await run(async (context) => await uninstallRows(context, OWNER, SLUG));

        await run(async (context) => {
            await context.db.insert("messages", {
                message: { content: "late", role: "user" },
                order: 0,
                status: "success",
                stepOrder: 0,
                text: "late",
                threadId,
                tool: false,
                userId: OWNER,
            });
        });

        const mayDelete = await run(async (context) => await claimGroupForDelete(context, begun.installId, begun.generation, threadId));

        expect(mayDelete).toBe(false);
        expect(await run(async (context) => await context.db.threads.findFirst({ where: { _id: threadId } }))).toMatchObject({
            pluginInstallId: "",
            pluginMarker: "",
        });
    });

    it("keeps a group that got a message after the claim, in the delete's own transaction", async () => {
        const { installId, skillId } = await installed();
        const secondSkillId = await run(
            async (context) =>
                await context.runMutation(createPluginSkill, {
                    description: "Critic",
                    instructions: "Critique.",
                    isPremium: true,
                    name: "Critic",
                    plan: "premium",
                    pluginInstallId: installId,
                    pluginMarker: markerFor(installId, "skill:critic"),
                    slug: "critic",
                    source: { type: "plugin" as const, version: "1.0.0" },
                    userId: OWNER,
                }),
        );
        const { threadId } = await run(
            async (context) =>
                await context.runMutation(createPluginGroupChat, {
                    mode: "round-robin",
                    model: "claude-haiku-5-5",
                    plan: "premium",
                    pluginInstallId: installId,
                    pluginMarker: markerFor(installId, "group:late"),
                    skillIds: [skillId, secondSkillId],
                    title: "Late panel",
                    userId: OWNER,
                }),
        );
        const begun = await run(async (context) => await uninstallRows(context, OWNER, SLUG));

        expect(await run(async (context) => await claimGroupForDelete(context, begun.installId, begun.generation, threadId))).toBe(true);

        await run(async (context) => {
            await context.db.insert("messages", {
                message: { content: "late", role: "user" },
                order: 0,
                status: "success",
                stepOrder: 0,
                text: "late",
                threadId,
                tool: false,
                userId: OWNER,
            });
        });

        const page = await run(async (context) => await context.runMutation(deleteAllForThreadIdAsync, { pluginInstallId: begun.installId, threadId }));

        expect(page).toMatchObject({ isDone: true, kept: true });
        expect(await run(async (context) => await context.db.threads.findFirst({ where: { _id: threadId } }))).toMatchObject({
            pluginInstallId: "",
            pluginMarker: "",
        });
        expect(await run(async (context) => await context.db.messages.findFirst({ where: { threadId } }))).not.toBeNull();

        // The kept group still names its skills, so the finish step keeps them and detaches them rather than deleting them.
        expect(begun.pendingSkills).toEqual([skillId]);
        // The keep itself detached the skill the group names, so an action that stops here leaves a state a retry can finish.
        expect(await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }))).toMatchObject({
            pluginInstallId: "",
            pluginMarker: "",
        });

        const finished = await run(
            async (context) =>
                await finishUninstallRows(context, begun.installId, begun.generation, { keptGroups: [threadId], pendingSkills: begun.pendingSkills }),
        );

        expect(finished).toMatchObject({ kept: ["Late panel", "Analyst"], removed: 0 });
        expect(await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }))).toMatchObject({
            pluginInstallId: "",
            pluginMarker: "",
        });
        expect(await run(async (context) => await context.db.skills.findFirst({ where: { _id: secondSkillId } }))).not.toBeNull();
    });

    /** A second skill of the install, so a group chat has the two participants it needs. */
    const secondSkillOf = async (installId: string): Promise<string> =>
        await run(
            async (context) =>
                await context.runMutation(createPluginSkill, {
                    description: "Critic",
                    instructions: "Critique.",
                    isPremium: true,
                    name: "Critic",
                    plan: "premium",
                    pluginInstallId: installId,
                    pluginMarker: markerFor(installId, "skill:critic"),
                    slug: "critic",
                    source: { type: "plugin" as const, version: "1.0.0" },
                    userId: OWNER,
                }),
        );

    it.each([
        ["a custom system prompt", { customSystemPrompt: "Always answer in rhyme." }],
        ["publishing", { isPublic: true }],
    ])("keeps and detaches an empty plugin chat the owner gave %s, at the claim and at the delete", async (_label, change) => {
        const { installId, skillId } = await installed();
        const secondSkill = await secondSkillOf(installId);
        const { threadId } = await run(
            async (context) =>
                await context.runMutation(createPluginGroupChat, {
                    mode: "round-robin",
                    model: "claude-haiku-5-5",
                    plan: "premium",
                    pluginInstallId: installId,
                    pluginMarker: markerFor(installId, "group:mine"),
                    skillIds: [skillId, secondSkill],
                    title: "Mine",
                    userId: OWNER,
                }),
        );
        const begun = await run(async (context) => await uninstallRows(context, OWNER, SLUG));

        expect(begun.groups).toEqual([threadId]);

        // Customized after the claim of the first call: the delete step itself keeps it.
        await run(async (context) => await context.db.patch("threads", threadId, change));

        const page = await run(
            async (context) =>
                await context.runMutation(deleteAllForThreadIdAsync, { pluginGeneration: begun.generation, pluginInstallId: begun.installId, threadId }),
        );

        expect(page).toMatchObject({ isDone: true, kept: true });
        expect(await run(async (context) => await context.db.threads.findFirst({ where: { _id: threadId } }))).toMatchObject({
            ...change,
            pluginInstallId: "",
            pluginMarker: "",
        });
    });

    it("claims an empty plugin chat with a custom prompt or a live private share as kept, and one with neither for deletion", async () => {
        const { installId, skillId } = await installed();
        const secondSkill = await secondSkillOf(installId);
        const make = async (key: string): Promise<string> => {
            const created = await run(
                async (context) =>
                    await context.runMutation(createPluginGroupChat, {
                        mode: "round-robin",
                        model: "claude-haiku-5-5",
                        plan: "premium",
                        pluginInstallId: installId,
                        pluginMarker: markerFor(installId, `group:${key}`),
                        skillIds: [skillId, secondSkill],
                        title: key,
                        userId: OWNER,
                    }),
            );

            return created.threadId;
        };
        const plain = await make("plain");
        const prompted = await make("prompted");
        const shared = await make("shared");
        const begun = await run(async (context) => await uninstallRows(context, OWNER, SLUG));
        const claim = async (threadId: string) => await run(async (context) => await claimGroupForDelete(context, begun.installId, begun.generation, threadId));

        await run(async (context) => {
            await context.db.patch("threads", prompted, { customSystemPrompt: "Be terse." });
            await context.db.insert("threadInvites", {
                expiresAt: Date.now() + 60_000,
                invitedBy: OWNER,
                invitedEmail: "invitee@example.com",
                inviteToken: "plugin-chat-invite",
                ownerId: OWNER,
                permission: "read",
                status: "pending",
                threadId: shared,
            });
        });

        expect(await claim(plain)).toBe(true);
        expect(await claim(prompted)).toBe(false);
        expect(await claim(shared)).toBe(false);
        expect(await run(async (context) => await context.db.threads.findFirst({ where: { _id: prompted } }))).toMatchObject({
            customSystemPrompt: "Be terse.",
            pluginInstallId: "",
        });
    });

    it("deletes a skill that only a deleted group named, in the finish step", async () => {
        const { installId, skillId } = await installed();
        const secondSkillId = await run(
            async (context) =>
                await context.runMutation(createPluginSkill, {
                    description: "Critic",
                    instructions: "Critique.",
                    isPremium: true,
                    name: "Critic",
                    plan: "premium",
                    pluginInstallId: installId,
                    pluginMarker: markerFor(installId, "skill:critic"),
                    slug: "critic",
                    source: { type: "plugin" as const, version: "1.0.0" },
                    userId: OWNER,
                }),
        );

        await run(
            async (context) =>
                await context.runMutation(createPluginGroupChat, {
                    mode: "round-robin",
                    model: "claude-haiku-5-5",
                    plan: "premium",
                    pluginInstallId: installId,
                    pluginMarker: markerFor(installId, "group:panel"),
                    skillIds: [skillId, secondSkillId],
                    title: "Panel",
                    userId: OWNER,
                }),
        );

        const begun = await run(async (context) => await uninstallRows(context, OWNER, SLUG));

        expect(begun.pendingSkills).toEqual([skillId]);
        expect(await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }))).not.toBeNull();

        // The action deletes the plugin's empty groups between begin and finish.
        await run(async (context) => {
            for (const groupId of begun.groups) {
                await context.db.delete("threads", groupId as never);
            }
        });
        expect(begun.groups).toHaveLength(1);
        expect(await run(async (context) => await context.db.get("threads", begun.groups[0] as never))).toBeNull();

        const finished = await run(
            async (context) => await finishUninstallRows(context, begun.installId, begun.generation, { pendingSkills: begun.pendingSkills }),
        );

        expect(finished.removed).toBe(1);
        expect(await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }))).toBeNull();
    });

    it("keeps a deferred skill the owner edited or shared while the groups were being deleted", async () => {
        const { installId, skillId } = await installed();
        const secondSkillId = await run(
            async (context) =>
                await context.runMutation(createPluginSkill, {
                    description: "Critic",
                    instructions: "Critique.",
                    isPremium: true,
                    name: "Critic",
                    plan: "premium",
                    pluginInstallId: installId,
                    pluginMarker: markerFor(installId, "skill:critic"),
                    slug: "critic",
                    source: { type: "plugin" as const, version: "1.0.0" },
                    userId: OWNER,
                }),
        );

        await run(
            async (context) =>
                await context.runMutation(createPluginGroupChat, {
                    mode: "round-robin",
                    model: "claude-haiku-5-5",
                    plan: "premium",
                    pluginInstallId: installId,
                    pluginMarker: markerFor(installId, "group:panel"),
                    skillIds: [skillId, secondSkillId],
                    title: "Panel",
                    userId: OWNER,
                }),
        );

        const begun = await run(async (context) => await uninstallRows(context, OWNER, SLUG));

        expect(begun.pendingSkills).toEqual([skillId]);

        await run(async (context) => await context.db.patch("skills", skillId, { instructions: "Edited after begin." }));

        const finished = await run(
            async (context) => await finishUninstallRows(context, begun.installId, begun.generation, { pendingSkills: begun.pendingSkills }),
        );

        expect(finished).toMatchObject({ kept: ["Analyst"], removed: 0 });
        expect(await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }))).toMatchObject({
            instructions: "Edited after begin.",
            pluginInstallId: "",
        });
    });

    it("drives a group's multi-page deletion itself, handing the continuation back instead of scheduling a second chain", async () => {
        const { installId, skillId } = await installed();
        const secondSkillId = await run(
            async (context) =>
                await context.runMutation(createPluginSkill, {
                    description: "Critic",
                    instructions: "Critique.",
                    isPremium: true,
                    name: "Critic",
                    plan: "premium",
                    pluginInstallId: installId,
                    pluginMarker: markerFor(installId, "skill:critic"),
                    slug: "critic",
                    source: { type: "plugin" as const, version: "1.0.0" },
                    userId: OWNER,
                }),
        );
        const { threadId } = await run(
            async (context) =>
                await context.runMutation(createPluginGroupChat, {
                    mode: "round-robin",
                    model: "claude-haiku-5-5",
                    plan: "premium",
                    pluginInstallId: installId,
                    pluginMarker: markerFor(installId, "group:big"),
                    skillIds: [skillId, secondSkillId],
                    title: "Big panel",
                    userId: OWNER,
                }),
        );

        // More pins than one batch removes: the delete needs a second page.
        await run(async (context) => {
            for (let index = 0; index < 120; index += 1) {
                await context.db.insert("threadPins", { createdAt: 1, messageRole: "user", threadId, updatedAt: 1, userId: OWNER });
            }
        });

        // A group with pins is kept at its first page, so the continuation is driven from the state a first page of an empty group
        // leaves: messages and streams done, pins still to go. The thread row is gone by then, so the page hands the rest to the
        // scheduled chain (which a caller that died could not lose) and reports done.
        const first = await run(
            async (context) =>
                await context.runMutation(deleteAllForThreadIdAsync, {
                    messagesDone: true,
                    pinsDone: false,
                    pluginInstallId: installId,
                    streamsDone: true,
                    threadId,
                }),
        );

        expect(first).toEqual({ isDone: true });

        const jobs = harness.scheduler.list().filter((job) => (job.args as { threadId?: string }).threadId === threadId);

        expect(jobs).toHaveLength(1);
        expect(jobs[0]!.args).not.toHaveProperty("pluginInstallId");

        let next: object | undefined = jobs[0]!.args as object;

        for (let call = 0; call < 10; call += 1) {
            const page = await run(async (context) => await context.runMutation(deleteAllForThreadIdAsync, next as never));

            if (page.isDone) {
                break;
            }

            next = harness.scheduler.list().findLast((job) => (job.args as { threadId?: string }).threadId === threadId)!.args as object;
        }

        const { page: pins } = await run(async (context) => await context.db.threadPins.findMany({ where: { threadId } }));

        expect(pins).toHaveLength(0);
    });

    it("hands the streams of a deleted group to the scheduled chain once its thread row is gone", async () => {
        const { installId, skillId } = await installed();
        const secondSkillId = await run(
            async (context) =>
                await context.runMutation(createPluginSkill, {
                    description: "Critic",
                    instructions: "Critique.",
                    isPremium: true,
                    name: "Critic",
                    plan: "premium",
                    pluginInstallId: installId,
                    pluginMarker: markerFor(installId, "skill:critic"),
                    slug: "critic",
                    source: { type: "plugin" as const, version: "1.0.0" },
                    userId: OWNER,
                }),
        );
        const { threadId } = await run(
            async (context) =>
                await context.runMutation(createPluginGroupChat, {
                    mode: "round-robin",
                    model: "claude-haiku-5-5",
                    plan: "premium",
                    pluginInstallId: installId,
                    pluginMarker: markerFor(installId, "group:streams"),
                    skillIds: [skillId, secondSkillId],
                    title: "Streaming panel",
                    userId: OWNER,
                }),
        );

        await run(async (context) => {
            await context.db.insert("streamingMessages", {
                order: 0,
                state: { kind: "streaming", lastHeartbeat: Date.now() },
                stateKind: "streaming",
                stepOrder: 0,
                threadId,
                userId: OWNER,
            } as never);
        });

        const page = await run(async (context) => await context.runMutation(deleteAllForThreadIdAsync, { pluginInstallId: installId, threadId }));

        // The thread row went on this page, but the streams are not finished (one more pass finds none): a scheduled job takes that over.
        expect(page).toEqual({ isDone: true });
        expect(await run(async (context) => await context.db.threads.findFirst({ where: { _id: threadId } }))).toBeNull();
        expect(harness.scheduler.list().map((job) => job.args)).toContainEqual(expect.objectContaining({ messagesDone: true, streamsDone: false, threadId }));
    });

    it("keeps a group that has pins but no messages, detached, because its deletion would need a second page", async () => {
        const { installId, skillId } = await installed();
        const secondSkillId = await run(
            async (context) =>
                await context.runMutation(createPluginSkill, {
                    description: "Critic",
                    instructions: "Critique.",
                    isPremium: true,
                    name: "Critic",
                    plan: "premium",
                    pluginInstallId: installId,
                    pluginMarker: markerFor(installId, "skill:critic"),
                    slug: "critic",
                    source: { type: "plugin" as const, version: "1.0.0" },
                    userId: OWNER,
                }),
        );
        const { threadId } = await run(
            async (context) =>
                await context.runMutation(createPluginGroupChat, {
                    mode: "round-robin",
                    model: "claude-haiku-5-5",
                    plan: "premium",
                    pluginInstallId: installId,
                    pluginMarker: markerFor(installId, "group:pinned"),
                    skillIds: [skillId, secondSkillId],
                    title: "Pinned panel",
                    userId: OWNER,
                }),
        );
        const begun = await run(async (context) => await uninstallRows(context, OWNER, SLUG));

        await run(async (context) => await context.db.insert("threadPins", { createdAt: 1, messageRole: "user", threadId, updatedAt: 1, userId: OWNER }));

        expect(await run(async (context) => await claimGroupForDelete(context, begun.installId, begun.generation, threadId))).toBe(false);
        expect(await run(async (context) => await context.db.threads.findFirst({ where: { _id: threadId } }))).toMatchObject({
            pluginInstallId: "",
            pluginMarker: "",
        });
    });

    it("keeps and detaches the skills, instead of refusing, when the owner has too many conversations to scan for group chats", async () => {
        const { skillId } = await installed();

        await run(async (context) => {
            for (let index = 0; index < 300; index += 1) {
                await context.db.insert("threads", { status: "active", title: `Chat ${String(index)}`, userId: OWNER });
            }
        });

        const begun = await run(async (context) => await uninstallRows(context, OWNER, SLUG));

        expect(begun).toMatchObject({ kept: ["Analyst"], removed: 0 });
        expect(await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }))).toMatchObject({
            pluginInstallId: "",
            pluginMarker: "",
        });
    });

    it("refuses a second claim made from the same read of the install, so two actions never both own it", async () => {
        const { installId } = await installed();
        const before = await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: installId } }));

        await run(async (context) => await uninstallRows(context, OWNER, SLUG));

        // The second action read the install before the first one claimed it, and still holds that row.
        const stale = async (context: any) => {
            const installs = { findFirst: async () => before, findMany: context.db.pluginInstalls.findMany };
            const db = new Proxy(context.db, { get: (target, key) => (key === "pluginInstalls" ? installs : Reflect.get(target, key)) });

            return { ...context, db };
        };

        await expect(run(async (context) => await uninstallRows(await stale(context), OWNER, SLUG))).rejects.toThrow("STALE_LEASE");
    });

    it("does not finish an uninstall of an install that is no longer being uninstalled", async () => {
        const { installId } = await installed();
        const install = await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: installId } }));

        await expect(run(async (context) => await finishUninstallRows(context, installId, install.generation))).rejects.toThrow("STALE_LEASE");
    });

    it("keeps a deferred skill that another group chat of the owner gained after begin", async () => {
        const { installId, skillId } = await installed();
        const secondSkillId = await run(
            async (context) =>
                await context.runMutation(createPluginSkill, {
                    description: "Critic",
                    instructions: "Critique.",
                    isPremium: true,
                    name: "Critic",
                    plan: "premium",
                    pluginInstallId: installId,
                    pluginMarker: markerFor(installId, "skill:critic"),
                    slug: "critic",
                    source: { type: "plugin" as const, version: "1.0.0" },
                    userId: OWNER,
                }),
        );

        await run(
            async (context) =>
                await context.runMutation(createPluginGroupChat, {
                    mode: "round-robin",
                    model: "claude-haiku-5-5",
                    plan: "premium",
                    pluginInstallId: installId,
                    pluginMarker: markerFor(installId, "group:panel"),
                    skillIds: [skillId, secondSkillId],
                    title: "Panel",
                    userId: OWNER,
                }),
        );

        const begun = await run(async (context) => await uninstallRows(context, OWNER, SLUG));

        expect(begun.pendingSkills).toEqual([skillId]);

        // After begin, the owner adds the skill to a group chat of their own.
        await run(async (context) => {
            await context.db.insert("threads", {
                groupChat: {
                    mode: "round-robin",
                    participants: [
                        { addedAt: 1, skillId },
                        { addedAt: 1, skillId: secondSkillId },
                    ],
                },
                status: "active",
                title: "My panel",
                userId: OWNER,
            });
        });

        const finished = await run(
            async (context) => await finishUninstallRows(context, begun.installId, begun.generation, { pendingSkills: begun.pendingSkills }),
        );

        expect(finished).toMatchObject({ kept: ["Analyst"], removed: 0 });
        expect(await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }))).toMatchObject({ pluginInstallId: "" });
    });

    it("deletes nothing at begin, then a plugin of nine skills over several finish calls, with the install last", async () => {
        const first = await run(
            async (context) => await context.runMutation(createInstallRow, { contentHash: HASH, pluginSlug: SLUG, userId: OWNER, version: "1.0.0" }),
        );
        const { installId } = first;
        const skillIds: string[] = [];

        for (let index = 0; index < 9; index += 1) {
            const skill = { description: `s${String(index)}`, instructions: `Do ${String(index)}.`, name: `S${String(index)}`, slug: `s${String(index)}` };
            const key = `skill:s${String(index)}`;

            await run(
                async (context) =>
                    await context.runMutation(recordIntent, {
                        contentHash: await skillRowHash(skill),
                        entryKey: key,
                        generation: first.generation,
                        installId,
                        kind: "skill",
                        userId: OWNER,
                    }),
            );

            const link = await run(async (context) => await context.db.pluginItems.findFirst({ where: { entryKey: key, installId } }));
            const itemId = link._id;
            const skillId = await run(
                async (context) =>
                    await context.runMutation(createPluginSkill, {
                        ...skill,
                        isPremium: true,
                        plan: "premium",
                        pluginInstallId: installId,
                        pluginMarker: markerFor(installId, key),
                        source: { type: "plugin" as const, version: "1.0.0" },
                        userId: OWNER,
                    }),
            );

            await run(
                async (context) => await context.runMutation(recordCreated, { generation: first.generation, installId, intentId: itemId, itemId: skillId }),
            );
            skillIds.push(skillId);
        }

        await run(async (context) => await context.runMutation(finishInstall, { generation: first.generation, installId }));

        const begun = await run(async (context) => await uninstallRows(context, OWNER, SLUG));

        expect(begun.pendingSkills).toHaveLength(9);

        for (const skillId of skillIds) {
            expect(await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }))).not.toBeNull();
        }

        const answers: boolean[] = [];
        let remaining = begun.pendingSkills;
        let removed = 0;

        for (let call = 0; call < 20; call += 1) {
            const finished = await run(
                async (context) => await finishUninstallRows(context, begun.installId, begun.generation, { pendingSkills: remaining, settled: call > 0 }),
            );

            answers.push(finished.hasMore);
            removed += finished.removed;
            remaining = remaining.slice(SKILLS_PER_CALL);

            if (!finished.hasMore) {
                break;
            }

            expect(await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: installId } }))).not.toBeNull();
        }

        // A call a skill (the skill row is the last global write of each), one for the links, then one for the slot and the install.
        expect(answers).toHaveLength(11);
        expect(answers.slice(0, 10).every(Boolean)).toBe(true);
        expect(answers[10]).toBe(false);
        expect(removed).toBe(9);

        for (const skillId of skillIds) {
            expect(await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }))).toBeNull();
        }

        expect(await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: installId } }))).toBeNull();
    });

    it("refuses the finish step, the group claim and the first delete page once the lease deadline has passed", async () => {
        const { installId, skillId } = await installed();
        const secondSkillId = await run(
            async (context) =>
                await context.runMutation(createPluginSkill, {
                    description: "Critic",
                    instructions: "Critique.",
                    isPremium: true,
                    name: "Critic",
                    plan: "premium",
                    pluginInstallId: installId,
                    pluginMarker: markerFor(installId, "skill:critic"),
                    slug: "critic",
                    source: { type: "plugin" as const, version: "1.0.0" },
                    userId: OWNER,
                }),
        );
        const { threadId } = await run(
            async (context) =>
                await context.runMutation(createPluginGroupChat, {
                    mode: "round-robin",
                    model: "claude-haiku-5-5",
                    plan: "premium",
                    pluginInstallId: installId,
                    pluginMarker: markerFor(installId, "group:panel"),
                    skillIds: [skillId, secondSkillId],
                    title: "Panel",
                    userId: OWNER,
                }),
        );
        const begun = await run(async (context) => await uninstallRows(context, OWNER, SLUG));

        await run(async (context) => await context.db.patch("pluginInstalls", installId, { leaseUntil: Date.now() - 1 }));

        await expect(run(async (context) => await finishUninstallRows(context, installId, begun.generation))).rejects.toThrow("STALE_LEASE");
        await expect(run(async (context) => await claimGroupForDelete(context, installId, begun.generation, threadId))).rejects.toThrow("STALE_LEASE");

        const page = await run(
            async (context) =>
                await context.runMutation(deleteAllForThreadIdAsync, { pluginGeneration: begun.generation, pluginInstallId: installId, threadId }),
        );

        expect(page).toMatchObject({ isDone: true, kept: true });
        expect(await run(async (context) => await context.db.threads.findFirst({ where: { _id: threadId } }))).not.toBeNull();
    });
});
