/**
 * What a plugin rollback, a set-aside restore and a set-aside drop keep: a skill a group names, an edited trigger, an owner's rename,
 * and a skill with many ratings.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { schemaWithShardedTables } from "../lib/test-schema";
import { removeImportedItem } from "../skills/bundle";
import { createPluginTrigger } from "../triggers/functions";
import { liveHashOf } from "./live-hash";
import { skillRowHash, triggerRowHash } from "./entry-hash";
import { createInstallRow, recordCreated, recordIntent } from "./install-steps";
import { markerFor } from "./logic";
import { detachSkill, patchSkillIfCurrent, setAsideSlug, slugToRestore } from "./set-aside";
import { dropSetAsideSkill, restoreSetAsideSkill } from "./set-aside-settle";

// The registry is lazy: a function is registered only once its module has been evaluated.
const { loadAllFunctions } = await import("../_generated/functions");

await loadAllFunctions();

vi.mock("../lib/shard-routes", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/shard-routes")>()),
        deleteShardRoute: async () => undefined,
        setShardRoute: async () => undefined,
    };
});

// A write conflict the store throws for the guarded skill write, instead of the refusal it returns.
const conflict = vi.hoisted(() => {
    return { on: false };
});

vi.mock("./set-aside", async (importOriginal) => {
    const original = await importOriginal<typeof import("./set-aside")>();

    return {
        ...original,
        patchSkillIfCurrent: async (...arguments_: Parameters<typeof original.patchSkillIfCurrent>) => {
            if (conflict.on) {
                throw new Error("write conflict");
            }

            return await original.patchSkillIfCurrent(...arguments_);
        },
    };
});

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/rate-limiter")>()),
        rateLimitGuard: async () => undefined,
    };
});

const OWNER = "owner-a";
const HASH = "c".repeat(64);
const SKILL = { description: "d", instructions: "i", name: "Mine", slug: "mine", userId: OWNER };

// What `@lunora/testing` answers (since alpha.360) for a generated reference it has no function for; it said "expected a registered mutation".
const RE_UNREGISTERED = /unknown functionPath "agent_threads:deleteAllForThreadIdAsync"/;

describe("plugin rollback and set-aside keeps", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(() => {
        harness = lunoraTest(schemaWithShardedTables(["skills", "skillStats", "skillHistory", "triggers"]) as never);
    });

    afterEach(() => {
        harness.close();
    });

    const run = async <T>(function_: (context: any) => Promise<T>): Promise<T> => await harness.run(async (context: any) => await function_(context));

    const install = async () => {
        const first = await run(
            async (context) => await context.runMutation(createInstallRow, { contentHash: HASH, pluginSlug: "daily-brief", userId: OWNER, version: "1.0.0" }),
        );

        return { generation: first.generation as number, installId: first.installId as string };
    };

    it("keeps a skill a group chat names when a rollback would delete it", async () => {
        const { generation, installId } = await install();
        const skillId = await run(async (context) => await context.db.insert("skills", SKILL));

        await run(
            async (context) =>
                await context.db.insert("threads", {
                    groupChat: { mode: "round-robin", participants: [{ addedAt: Date.now(), skillId }] },
                    status: "active",
                    title: "Panel",
                    userId: OWNER,
                }),
        );

        const outcome = await run(
            async (context) => await context.runMutation(removeImportedItem, { id: skillId, kind: "skill", lease: { generation, installId }, userId: OWNER }),
        );

        expect(outcome).toStrictEqual({ kept: true });
        expect(await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }))).not.toBeNull();
    });

    it("keeps a skill that was rated meanwhile when a rollback would delete it", async () => {
        const { generation, installId } = await install();
        const skillId = await run(async (context) => await context.db.insert("skills", SKILL));

        await run(async (context) => await context.db.insert("skillStats", { ratingCount: 1, skillId, usageCount: 0 }));

        const outcome = await run(
            async (context) => await context.runMutation(removeImportedItem, { id: skillId, kind: "skill", lease: { generation, installId }, userId: OWNER }),
        );

        expect(outcome).toStrictEqual({ kept: true });
        expect(await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }))).not.toBeNull();
    });

    describe("a group chat", () => {
        // A group as the install made it, its link recording the live hash it had then.
        const made = async () => {
            const { generation, installId } = await install();
            const threadId = await run(
                async (context) =>
                    await context.db.insert("threads", {
                        groupChat: { mode: "round-robin", participants: [] },
                        pluginInstallId: installId,
                        pluginMarker: markerFor(installId, "group:panel"),
                        status: "active",
                        title: "Panel",
                        userId: OWNER,
                    }),
            );
            const contentHash = await run(async (context) => await liveHashOf(context, installId, { entryKey: "group:panel", kind: "group" }));
            const intentId = await run(
                async (context) =>
                    await context.runMutation(recordIntent, { contentHash, entryKey: "group:panel", generation, installId, kind: "group", userId: OWNER }),
            );

            await run(async (context) => await context.runMutation(recordCreated, { generation, installId, intentId, itemId: threadId }));

            return { generation, installId, threadId };
        };
        const rollBack = async (item: Awaited<ReturnType<typeof made>>) =>
            await run(
                async (context) =>
                    await context.runMutation(removeImportedItem, {
                        id: item.threadId,
                        kind: "group",
                        lease: { generation: item.generation, installId: item.installId },
                        userId: OWNER,
                    }),
            );
        const threadOf = async (threadId: string) => await run(async (context) => await context.db.threads.findFirst({ where: { _id: threadId } }));

        it("goes on to the delete while it is as the install created it", async () => {
            const item = await made();

            // The thread delete is a mutation this harness does not register: reaching it means the rollback did not keep the group.
            await expect(rollBack(item)).rejects.toThrow(RE_UNREGISTERED);
        });

        it("is kept by a rollback once the owner renamed it", async () => {
            const item = await made();

            await run(async (context) => await context.db.patch("threads", item.threadId, { title: "Renamed by the owner" }));

            expect(await rollBack(item)).toStrictEqual({ kept: true });
            expect(await threadOf(item.threadId)).not.toBeNull();
        });

        it("is kept by a rollback once the owner made a guest link for it", async () => {
            const item = await made();

            await run(
                async (context) =>
                    await context.db.insert("threadGuestLinks", {
                        createdAt: Date.now(),
                        expiresAt: Date.now() + 60_000,
                        linkHash: "guest-link-hash",
                        threadId: item.threadId,
                        userId: OWNER,
                    }),
            );

            expect(await rollBack(item)).toStrictEqual({ kept: true });
            expect(await threadOf(item.threadId)).not.toBeNull();
        });

        it("is kept by a rollback once the owner shared it privately", async () => {
            const item = await made();

            await run(
                async (context) =>
                    await context.db.insert("threadAccess", {
                        grantedAt: Date.now(),
                        grantedBy: OWNER,
                        ownerId: OWNER,
                        permission: "read",
                        threadId: item.threadId,
                        userId: "user-guest",
                    }),
            );

            expect(await rollBack(item)).toStrictEqual({ kept: true });
            expect(await threadOf(item.threadId)).not.toBeNull();
        });

        it("is deleted by a rollback when its only shares were revoked or have lapsed", async () => {
            const item = await made();

            await run(async (context) => {
                await context.db.insert("threadInvites", {
                    expiresAt: Date.now() + 60_000,
                    invitedBy: OWNER,
                    invitedEmail: "a@example.com",
                    inviteToken: "revoked-token",
                    permission: "read",
                    status: "revoked",
                    threadId: item.threadId,
                });
                await context.db.insert("threadInvites", {
                    expiresAt: Date.now() - 60_000,
                    invitedBy: OWNER,
                    invitedEmail: "b@example.com",
                    inviteToken: "stale-token",
                    permission: "read",
                    status: "pending",
                    threadId: item.threadId,
                });
                await context.db.insert("threadAccess", {
                    expiresAt: Date.now() - 60_000,
                    grantedAt: Date.now() - 120_000,
                    grantedBy: OWNER,
                    ownerId: OWNER,
                    permission: "read",
                    threadId: item.threadId,
                    userId: "user-guest",
                });
                await context.db.insert("threadGuestLinks", {
                    createdAt: Date.now() - 120_000,
                    expiresAt: Date.now() - 60_000,
                    linkHash: "expired-link-hash",
                    threadId: item.threadId,
                    userId: OWNER,
                });
            });

            // Reaching the unregistered delete means no lapsed share kept the group.
            await expect(rollBack(item)).rejects.toThrow(RE_UNREGISTERED);
        });

        it("is kept by a rollback while an invite is still pending", async () => {
            const item = await made();

            await run(
                async (context) =>
                    await context.db.insert("threadInvites", {
                        expiresAt: Date.now() + 60_000,
                        invitedBy: OWNER,
                        invitedEmail: "a@example.com",
                        inviteToken: "live-token",
                        permission: "read",
                        status: "pending",
                        threadId: item.threadId,
                    }),
            );

            expect(await rollBack(item)).toStrictEqual({ kept: true });
        });
    });

    describe("a trigger", () => {
        const scheduled = { cronExpression: "0 9 * * *", model: "claude-haiku-5-5", name: "Daily", type: "schedule" as const };

        const made = async () => {
            const { generation, installId } = await install();
            const intentId = await run(
                async (context) =>
                    await context.runMutation(recordIntent, {
                        contentHash: await triggerRowHash(scheduled),
                        entryKey: "trigger:0",
                        generation,
                        installId,
                        kind: "trigger",
                        userId: OWNER,
                    }),
            );
            const created = await run(
                async (context) =>
                    await context.runMutation(createPluginTrigger, {
                        ...scheduled,
                        plan: "premium",
                        pluginInstallId: installId,
                        pluginMarker: markerFor(installId, "trigger:0"),
                        userId: OWNER,
                    }),
            );

            await run(async (context) => await context.runMutation(recordCreated, { generation, installId, intentId, itemId: created.triggerId }));

            return { generation, installId, triggerId: created.triggerId as string };
        };
        const rollBack = async (item: Awaited<ReturnType<typeof made>>) =>
            await run(
                async (context) =>
                    await context.runMutation(removeImportedItem, {
                        id: item.triggerId,
                        kind: "trigger",
                        lease: { generation: item.generation, installId: item.installId },
                        userId: OWNER,
                    }),
            );

        it("is kept by a rollback once the owner edited it", async () => {
            const item = await made();

            await run(async (context) => await context.db.patch("triggers", item.triggerId, { description: "Edited in another tab." }));

            expect(await rollBack(item)).toStrictEqual({ kept: true });
            expect(await run(async (context) => await context.db.triggers.findFirst({ where: { _id: item.triggerId } }))).not.toBeNull();
        });

        it("is deleted by a rollback while it is as the install created it", async () => {
            const item = await made();

            expect(await rollBack(item)).toStrictEqual({ kept: false });
            expect(await run(async (context) => await context.db.triggers.findFirst({ where: { _id: item.triggerId } }))).toBeNull();
        });
    });

    describe("a set-aside skill", () => {
        const setAside = async (extra: Record<string, unknown> = {}) => {
            const at = 1_700_000_000_000;
            const skillId = await run(
                async (context) =>
                    await context.db.insert("skills", {
                        ...SKILL,
                        pluginSetAsideAt: at,
                        pluginSetAsideSlug: "mine",
                        slug: "mine",
                    }),
            );

            // The moved slug names the skill's id, known only after the insert.
            await run(async (context) => await context.db.patch("skills", skillId, { slug: setAsideSlug("mine", at, skillId), ...extra }));

            return { at, skillId };
        };

        it("goes back to its old slug while it still holds the moved one", async () => {
            const { skillId } = await setAside();
            const skill = await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }));

            expect(await run(async (context) => await slugToRestore(context, skill))).toBe("mine");
        });

        it("keeps the slug the owner renamed it to while it was set aside", async () => {
            const { skillId } = await setAside({ slug: "renamed" });
            const skill = await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }));

            expect(await run(async (context) => await slugToRestore(context, skill))).toBe("renamed");

            await run(async (context) => await restoreSetAsideSkill(context, skill, undefined));

            expect(await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }))).toMatchObject({ slug: "renamed" });
        });

        it("puts the link back when the guarded skill write throws a write conflict", async () => {
            const { installId } = await install();
            const { skillId } = await setAside({ pluginInstallId: installId });
            const skill = await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }));
            const linkId = await run(
                async (context) =>
                    await context.db.insert("pluginItems", {
                        contentHash: await skillRowHash(skill),
                        createdAt: Date.now(),
                        entryKey: "skill:mine",
                        installId,
                        itemId: skillId,
                        kind: "skill",
                        state: "created",
                        userId: OWNER,
                    }),
            );
            const link = await run(async (context) => await context.db.pluginItems.findFirst({ where: { _id: linkId } }));

            conflict.on = true;

            try {
                await expect(run(async (context) => await restoreSetAsideSkill(context, skill, link))).rejects.toThrow("write conflict");
            } finally {
                conflict.on = false;
            }

            const after = await run(async (context) => await context.db.pluginItems.findFirst({ where: { _id: linkId } }));

            expect(after.pendingHash || "").toBe("");
        });

        it("restores from the row as it is now: an edit made after the caller read it stays", async () => {
            const { skillId } = await setAside();
            const stale = await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }));

            await run(async (context) => await context.db.patch("skills", skillId, { instructions: "edited by the owner", updatedAt: Date.now() + 1000 }));
            await run(async (context) => await restoreSetAsideSkill(context, stale, undefined));

            expect(await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }))).toMatchObject({
                instructions: "edited by the owner",
                slug: "mine",
            });
        });

        it("detaches from the row as it is now: an edit made after the caller read it stays", async () => {
            const { skillId } = await setAside();
            const stale = await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }));

            await run(async (context) => await context.db.patch("skills", skillId, { instructions: "edited by the owner", updatedAt: Date.now() + 1000 }));
            await run(async (context) => await detachSkill(context, stale));

            const after = await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }));

            expect(after).toMatchObject({ instructions: "edited by the owner", pluginInstallId: "" });
            expect(after.pluginSetAsideAt).toBeUndefined();
        });

        it("refuses a write when the row moved between its read and the write", async () => {
            const { skillId } = await setAside();

            await run(async (context) => await context.db.patch("skills", skillId, { updatedAt: 1000 }));

            const current = await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }));

            await run(async (context) => await context.db.patch("skills", skillId, { updatedAt: 1005 }));

            expect(await run(async (context) => await patchSkillIfCurrent(context, current, { pluginInstallId: "" }))).toBe(false);
            expect(await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }))).toMatchObject({ updatedAt: 1005 });
        });

        it("is detached, not deleted, when it has many ratings", async () => {
            const { skillId } = await setAside();

            await run(async (context) => await context.db.insert("skillStats", { rating: 4, ratingCount: 30, skillId }));

            const skill = await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }));
            const link = { contentHash: "x", pendingHash: "", state: "created" as const };

            expect(await run(async (context) => await dropSetAsideSkill(context, skill, link, OWNER))).toBe(false);
            expect(await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }))).toMatchObject({ pluginInstallId: "" });
        });
    });
});
