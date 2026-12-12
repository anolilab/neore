import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import schema from "../../schema";
import { createInstallRow } from "../../plugins/install-steps";
import { createPluginSkill } from "../../skills/create-skill";
import { createPluginGroupChat } from "./functions";

const OWNER = "owner-a";
const INSTALL = "install-1";
const GROUP_MARKER = `${INSTALL}:group:panel`;

const skill = (slug: string) => {
    return {
        description: `The ${slug} persona`,
        instructions: `Speak as ${slug}.`,
        isPremium: true,
        name: slug,
        plan: "premium",
        pluginInstallId: INSTALL,
        pluginMarker: `${INSTALL}:skill:${slug}`,
        slug,
        source: { type: "plugin" as const, version: "1.0.0" },
        userId: OWNER,
    };
};

describe("plugin group chats", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(async () => {
        // The registry is lazy: a function is registered only once its module has been evaluated.
        const { loadAllFunctions } = await import("../../_generated/functions");

        await loadAllFunctions();
        harness = lunoraTest(schema as never);
    });

    afterEach(() => {
        harness.close();
    });

    const groupInput = (skillIds: string[]) => {
        return {
            mode: "round-robin" as const,
            model: "claude-haiku-5-5",
            plan: "premium",
            pluginInstallId: INSTALL,
            pluginMarker: GROUP_MARKER,
            skillIds,
            title: "Panel",
            userId: OWNER,
        };
    };

    const groupsWithMarker = async () =>
        await harness.run(
            async (context: any) =>
                await context.db
                    .query("threads")
                    .withIndex("by_plugin_marker", (q: any) => q.eq("pluginMarker", GROUP_MARKER))
                    .collect(),
        );

    it("creates the group once, and a second call with the same marker returns the same thread and creates nothing", async () => {
        const first = await harness.run(async (context: any) => {
            const a = await context.runMutation(createPluginSkill, skill("analyst"));
            const b = await context.runMutation(createPluginSkill, skill("critic"));

            return await context.runMutation(createPluginGroupChat, groupInput([a, b]));
        });

        const second = await harness.run(async (context: any) => {
            const skills = await context.db.skills.findMany({ where: { userId: OWNER } });
            const ids = skills.page.map((row: any) => row._id);

            return await context.runMutation(createPluginGroupChat, groupInput(ids));
        });

        expect(second).toEqual(first);

        const rows = await groupsWithMarker();

        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ pluginInstallId: INSTALL, pluginMarker: GROUP_MARKER, userId: OWNER });
    });

    it("starts the group in the owner's default permission mode, and never grants a full default", async () => {
        const create = async (defaultPermissionMode: "full" | "supervised") => {
            await harness.run(async (context: any) => {
                const existing = await context.db
                    .query("userSettings")
                    .withIndex("by_userId", (q: any) => q.eq("userId", OWNER))
                    .unique();

                if (existing) {
                    await context.db.patch("userSettings", existing._id, { defaultPermissionMode });
                } else {
                    await context.db.insert("userSettings", { defaultPermissionMode, userId: OWNER });
                }
            });
            await harness.run(async (context: any) => {
                const a = await context.runMutation(createPluginSkill, skill(`a-${defaultPermissionMode}`));
                const b = await context.runMutation(createPluginSkill, skill(`b-${defaultPermissionMode}`));

                await context.runMutation(createPluginGroupChat, { ...groupInput([a, b]), pluginMarker: `m-${defaultPermissionMode}` });
            });

            const groups = await harness.run(
                async (context: any) =>
                    await context.db
                        .query("threads")
                        .withIndex("by_plugin_marker", (q: any) => q.eq("pluginMarker", `m-${defaultPermissionMode}`))
                        .collect(),
            );

            return groups[0];
        };

        const supervised = await create("supervised");
        const full = await create("full");

        expect(supervised.permissionMode).toBe("supervised");
        expect(full.permissionMode).not.toBe("full");
    });

    it("points the group found by its marker at the skills it is given now, after a repair recreated one", async () => {
        const { a, b, c } = await harness.run(async (context: any) => {
            const first = await context.runMutation(createPluginSkill, skill("analyst"));
            const second = await context.runMutation(createPluginSkill, skill("critic"));

            await context.runMutation(createPluginGroupChat, groupInput([first, second]));
            await context.db.delete("skills", second);

            return { a: first, b: second, c: await context.runMutation(createPluginSkill, skill("critic-again")) };
        });

        await harness.run(async (context: any) => await context.runMutation(createPluginGroupChat, groupInput([a, c])));

        const [group] = await groupsWithMarker();

        expect(group.groupChat.participants.map((participant: any) => participant.skillId)).toEqual([a, c]);
        expect(group.groupChat.participants.some((participant: any) => participant.skillId === b)).toBe(false);
    });

    it("leaves the owner's own edits to a found group alone: only a deleted participant is replaced", async () => {
        const { a, c, d } = await harness.run(async (context: any) => {
            const first = await context.runMutation(createPluginSkill, skill("analyst"));
            const second = await context.runMutation(createPluginSkill, skill("critic"));
            const extra = await context.runMutation(createPluginSkill, skill("extra"));
            const { threadId } = await context.runMutation(createPluginGroupChat, groupInput([first, second]));
            const thread = await context.db.threads.findFirst({ where: { _id: threadId } });

            // The owner added a third participant and set a round count; then one plugin skill is deleted and recreated.
            await context.db.patch("threads", threadId, {
                groupChat: { ...thread.groupChat, debateRounds: 7, participants: [...thread.groupChat.participants, { addedAt: 1, skillId: extra }] },
            });
            await context.db.delete("skills", second);

            return { a: first, c: await context.runMutation(createPluginSkill, skill("critic-again")), d: extra };
        });

        await harness.run(async (context: any) => await context.runMutation(createPluginGroupChat, groupInput([a, c])));

        const [group] = await groupsWithMarker();

        expect(group.groupChat.participants.map((participant: any) => participant.skillId)).toEqual([a, c, d]);
        expect(group.groupChat.debateRounds).toBe(7);
    });

    it("does not repoint a found group for an action whose generation the install has moved past", async () => {
        const { a, b, c, install } = await harness.run(async (context: any) => {
            const first = await context.runMutation(createPluginSkill, skill("analyst"));
            const second = await context.runMutation(createPluginSkill, skill("critic"));

            await context.runMutation(createPluginGroupChat, groupInput([first, second]));
            await context.db.delete("skills", second);

            const row = await context.runMutation(createInstallRow, { contentHash: "a".repeat(64), pluginSlug: "panel", userId: OWNER, version: "1.0.0" });

            await context.db.patch("pluginInstalls", row.installId, { generation: row.generation + 1 });

            return { a: first, b: second, c: await context.runMutation(createPluginSkill, skill("critic-again")), install: row };
        });

        await expect(
            harness.run(
                async (context: any) =>
                    await context.runMutation(createPluginGroupChat, {
                        ...groupInput([a, c]),
                        generation: install.generation,
                        pluginInstallId: install.installId,
                    }),
            ),
        ).rejects.toThrow("STALE_LEASE");

        const [group] = await groupsWithMarker();

        expect(group.groupChat.participants.map((participant: any) => participant.skillId)).toEqual([a, b]);
    });

    it("creates no group while the account is being erased", async () => {
        const first = await harness.run(async (context: any) => await context.runMutation(createPluginSkill, skill("analyst")));
        const second = await harness.run(async (context: any) => await context.runMutation(createPluginSkill, skill("critic")));

        await harness.run(async (context: any) => await context.db.insert("accountMoves", { createdAt: Date.now(), kind: "erasing", userId: OWNER }));

        await expect(harness.run(async (context: any) => await context.runMutation(createPluginGroupChat, groupInput([first, second])))).rejects.toThrow(
            "being deleted",
        );
        expect(await groupsWithMarker()).toHaveLength(0);
    });
});
