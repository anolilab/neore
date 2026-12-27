import { lunoraTest } from "@lunora/testing";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ROOT_SHARD_KEY, runInShard } from "../../lib/shard-context";
import { skillRowHash } from "../../plugins/entry-hash";
import { createInstallRow, finishInstall, recordCreated, recordIntent } from "../../plugins/install-steps";
import { markerFor } from "../../plugins/logic";
import { finishUninstallRows, uninstallRows } from "../../plugins/uninstall";
import { removeChild } from "../../plugins/update-apply";
import schema from "../../schema";
import { createPluginSkill } from "../../skills/create-skill";
import { erasePersistentStreamsForUser } from "../gdpr";
import { indexedGroupUsers, THREAD_READS_PER_LOOKUP } from "./skill-index";
import {
    advanceIndex,
    advanceOwnerIndex,
    INDEX_STEPS_PER_ACTION,
    runGroupSkillIndexStep,
    sweepGroupSkillIndex,
    THREADS_PER_STEP,
    walkIndexSteps,
} from "./skill-index-backfill";

// The registry is lazy: a function is registered only once its module has been evaluated.
const { loadAllFunctions } = await import("../../_generated/functions");

await loadAllFunctions();

const OWNER = "owner-a";
const SLUG = "daily-brief";
const HASH = "e".repeat(64);
const ANALYST = { description: "Analyst", instructions: "Analyse.", name: "Analyst", slug: "analyst" };

const group = (...skillIds: string[]) => {
    return {
        mode: "round-robin" as const,
        participants: skillIds.map((skillId) => {
            return { addedAt: 1, skillId };
        }),
    };
};

describe("the group-chat skill index", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(() => {
        harness = lunoraTest(schema as never);
    });

    afterEach(() => {
        harness.close();
    });

    const run = async <T>(function_: (context: any) => Promise<T>): Promise<T> => await harness.run(async (context: any) => await function_(context));
    const rows = async (skillId?: string) => {
        const { page } = await run(async (context) => await context.db.groupChatSkills.findMany({ where: skillId === undefined ? {} : { skillId } }));

        return page;
    };
    const skillsOf = async () => {
        const all = await rows();

        return all.map((row: any) => row.skillId).toSorted((a: string, b: string) => a.localeCompare(b));
    };
    const sweep = async () => {
        // Each step schedules the next; the harness does not run the scheduler, so a sweep is repeated until the mark is set.
        for (let index = 0; index < 40; index += 1) {
            await run(async (context) => await runInShard(OWNER, async () => await context.runMutation(sweepGroupSkillIndex, {})));

            if (await complete()) {
                return;
            }
        }
    };
    const complete = async () => {
        const state = await run(async (context) => await context.db.groupChatSkillIndex.findFirst({ where: { userId: OWNER } }));

        return state?.completedAt !== undefined;
    };

    /** The plugin's skill, installed and linked, as the install does it. */
    const installed = async () => {
        const first = await run(
            async (context) => await context.runMutation(createInstallRow, { contentHash: HASH, pluginSlug: SLUG, userId: OWNER, version: "1.0.0" }),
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

        return { generation: first.generation, installId, skillId };
    };

    const manyChats = async (count: number) => {
        await run(async (context) => {
            for (let index = 0; index < count; index += 1) {
                await context.db.insert("threads", { status: "active", title: `Chat ${String(index)}`, userId: OWNER });
            }
        });
    };

    /** The oldest group chat of the owner, then 300 newer plain chats, so a scan of the newest 300 never sees it. */
    const groupBeyondScan = async (skillId: string) => {
        await run(async (context) => {
            await context.db.insert("threads", { groupChat: group(skillId), status: "active", title: "Old panel", updatedAt: 1, userId: OWNER });
        });
        await run(async (context) => {
            for (let index = 0; index < 300; index += 1) {
                await context.db.insert("threads", { status: "active", title: `Chat ${String(index)}`, updatedAt: 10 + index, userId: OWNER });
            }
        });
    };

    const skillExists = async (skillId: string) => (await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }))) !== null;

    it("follows a group chat's insert, participant edit, and delete", async () => {
        const threadId = await run(async (context) => await context.db.insert("threads", { groupChat: group("a", "b"), status: "active", userId: OWNER }));

        expect(await skillsOf()).toStrictEqual(["a", "b"]);

        await run(async (context) => await context.db.patch("threads", threadId, { groupChat: { ...group("b", "c"), synthesizerSkillId: "c" } }));

        expect(await skillsOf()).toStrictEqual(["b", "c"]);

        await run(async (context) => await context.db.patch("threads", threadId, { title: "Renamed", updatedAt: 5 }));

        expect(await rows()).toHaveLength(2);

        await run(async (context) => await context.db.delete("threads", threadId));

        expect(await rows()).toHaveLength(0);
    });

    it("adds no index rows for a group chat created once the owner's erasure has begun", async () => {
        await run(async (context) => {
            await context.db.insert("gdprRequests", {
                requestedAt: 1,
                requestType: "deletion",
                status: "processing",
                userEmail: "a@example.com",
                userId: OWNER,
            });
        });
        await run(async (context) => await context.db.insert("threads", { groupChat: group("a"), status: "active", userId: OWNER }));

        expect(await rows()).toHaveLength(0);
    });

    it("indexes a thread inserted under an explicit id, as the account merge does", async () => {
        await run(async (context) => await context.db.insert("threads", { groupChat: group("a"), status: "active", userId: OWNER }, { allowExplicitId: true }));

        expect(await rows("a")).toHaveLength(1);
    });

    it("marks the owner's index complete once the backfill has walked every thread, and indexes one the triggers missed", async () => {
        await manyChats(120);
        await run(async (context) => {
            await context.db.insert("threads", { groupChat: group("a"), status: "active", userId: OWNER });
        });
        // A group chat from before the index: no rows.
        const stale = await rows();

        for (const row of stale) {
            await run(async (context) => await context.db.delete("groupChatSkills", row._id));
        }

        expect(await complete()).toBe(false);

        await sweep();

        expect(await complete()).toBe(true);
        expect(await rows("a")).toHaveLength(1);
    });

    it("erases the index and its state with the user", async () => {
        await run(async (context) => await context.db.insert("threads", { groupChat: group("a"), status: "active", userId: OWNER }));
        await sweep();

        await run(async (context) => await erasePersistentStreamsForUser(context, OWNER));

        expect(await rows()).toHaveLength(0);
        expect(await run(async (context) => await context.db.groupChatSkillIndex.findFirst({ where: { userId: OWNER } }))).toBeNull();
    });

    it("lets an update remove a dropped skill for an owner with over 300 chats once the index is complete", async () => {
        const { generation, installId, skillId } = await installed();

        await manyChats(301);
        await sweep();

        const removed = await run(
            async (context) => await context.runMutation(removeChild, { entryKey: "skill:analyst", generation, installId, userId: OWNER }),
        );

        expect(removed).toBe(true);
        expect(await skillExists(skillId)).toBe(false);
    });

    it("keeps a skill named by a group chat beyond the newest 300, with the index complete", async () => {
        const { generation, installId, skillId } = await installed();

        await groupBeyondScan(skillId);
        await sweep();

        const removed = await run(
            async (context) => await context.runMutation(removeChild, { entryKey: "skill:analyst", generation, installId, userId: OWNER }),
        );

        expect(removed).toBe(false);
        expect(await skillExists(skillId)).toBe(true);
    });

    it("keeps the bounded scan for an owner with no complete index: a full index page of chats, and the skill is kept", async () => {
        const { generation, installId, skillId } = await installed();

        await manyChats(THREADS_PER_STEP);

        const removed = await run(
            async (context) => await context.runMutation(removeChild, { entryKey: "skill:analyst", generation, installId, userId: OWNER }),
        );

        expect(removed).toBe(false);
        expect(await skillExists(skillId)).toBe(true);
    });

    it("keeps an uninstalled skill of an owner with no complete index and a full page of chats, reading no more than one index page", async () => {
        const { skillId } = await installed();

        await manyChats(THREADS_PER_STEP);

        const begun = await run(async (context) => await runInShard(OWNER, async () => await uninstallRows(context, OWNER, SLUG)));

        expect(begun.pendingSkills).toStrictEqual([]);
        expect(begun.kept).toContain("Analyst");
        expect(await skillExists(skillId)).toBe(true);
    });

    it("lets an uninstall delete an unused unedited skill for an owner with over 300 chats once the index is complete", async () => {
        const { installId, skillId } = await installed();

        await manyChats(301);
        await sweep();

        const begun = await run(async (context) => await runInShard(OWNER, async () => await uninstallRows(context, OWNER, SLUG)));

        await run(async (context) => await finishUninstallRows(context, installId, begun.generation, { pendingSkills: begun.pendingSkills }));

        expect(await skillExists(skillId)).toBe(false);
    });

    it("refuses an uninstall while a group chat beyond the newest 300 names the plugin's skill, with the index complete", async () => {
        const { skillId } = await installed();

        await groupBeyondScan(skillId);
        await sweep();

        await expect(run(async (context) => await runInShard(OWNER, async () => await uninstallRows(context, OWNER, SLUG)))).rejects.toThrow("Old panel");
    });

    describe("past 100 chats naming one skill", () => {
        const ownGroups = async (installId: string, skillId: string, count: number): Promise<Set<string>> =>
            await run(async (context) => {
                const ids = new Set<string>();

                for (let index = 0; index < count; index += 1) {
                    ids.add(await context.db.insert("threads", { groupChat: group(skillId), pluginInstallId: installId, status: "active", userId: OWNER }));
                }

                return ids;
            });

        it("finds a chat outside the plugin behind 120 of the plugin's own", async () => {
            const { installId, skillId } = await installed();

            const own = await ownGroups(installId, skillId, 120);

            await run(async (context) => await context.db.insert("threads", { groupChat: group(skillId), status: "active", title: "Outside", userId: OWNER }));
            await sweep();

            const found = await run(async (context) => await indexedGroupUsers(context, OWNER, [skillId], installId, own));

            expect(found?.unknown).toBe(false);
            expect(found?.users.map((thread: any) => thread.title)).toStrictEqual(["Outside"]);
        });

        it("reports no user and nothing unknown when all 120 rows are the plugin's own", async () => {
            const { installId, skillId } = await installed();

            const own = await ownGroups(installId, skillId, 120);

            await sweep();

            const found = await run(async (context) => await indexedGroupUsers(context, OWNER, [skillId], installId, own));

            expect(found).toStrictEqual({ unknown: false, users: [] });
        });

        it("reads no thread document of the plugin's own groups", async () => {
            const { installId, skillId } = await installed();

            const own = await ownGroups(installId, skillId, 30);

            await sweep();

            const reads = await run(async (context) => {
                const get = vi.spyOn(context.db, "get");

                await indexedGroupUsers(context, OWNER, [skillId], installId, own);

                return get.mock.calls.length;
            });

            expect(reads).toBe(0);
        });

        it("reads at most THREAD_READS_PER_LOOKUP other threads and reports the rest unknown", async () => {
            const { installId, skillId } = await installed();

            await run(async (context) => {
                for (let index = 0; index < THREAD_READS_PER_LOOKUP + 5; index += 1) {
                    await context.db.insert("threads", { groupChat: group(skillId), pluginInstallId: installId, status: "active", userId: OWNER });
                }
            });
            await sweep();

            const outcome = await run(async (context) => {
                const get = vi.spyOn(context.db, "get");
                const found = await indexedGroupUsers(context, OWNER, [skillId], installId);

                return { found, reads: get.mock.calls.length };
            });

            expect(outcome.reads).toBe(THREAD_READS_PER_LOOKUP);
            expect(outcome.found?.unknown).toBe(true);
        });
    });

    describe("advanceOwnerIndex", () => {
        const advance = async () => {
            await run(async (context) => await runInShard(OWNER, async () => await advanceOwnerIndex(context, OWNER)));
        };

        it("completes the index of an owner within the action's step budget, which the uninstall begin does not do", async () => {
            await installed();
            await manyChats(THREADS_PER_STEP * (INDEX_STEPS_PER_ACTION - 1));

            expect(await complete()).toBe(false);

            await run(async (context) => await runInShard(OWNER, async () => await uninstallRows(context, OWNER, SLUG)));

            expect(await complete()).toBe(false);

            await run(
                async (context) =>
                    await runInShard(
                        OWNER,
                        async () => await walkIndexSteps(async (scheduleRest) => await context.runMutation(advanceIndex, { scheduleRest, userId: OWNER })),
                    ),
            );

            expect(await complete()).toBe(true);
        });

        it("walks one page per mutation and reports whether the walk is over", async () => {
            await manyChats(THREADS_PER_STEP * 2 + 1);

            const calls: boolean[] = [];

            await run(
                async (context) =>
                    await runInShard(OWNER, async () => {
                        await walkIndexSteps(async (scheduleRest) => {
                            const done = await context.runMutation(advanceIndex, { scheduleRest, userId: OWNER });

                            calls.push(done);

                            return done;
                        });
                    }),
            );

            expect(calls).toStrictEqual([false, false, true]);
            expect(await complete()).toBe(true);
        });

        it("stops after the step budget and leaves the rest of a larger owner's threads", async () => {
            await manyChats(THREADS_PER_STEP * (INDEX_STEPS_PER_ACTION + 2));

            let calls = 0;

            await run(
                async (context) =>
                    await runInShard(OWNER, async () => {
                        await walkIndexSteps(async (scheduleRest) => {
                            calls += 1;

                            return await context.runMutation(advanceIndex, { scheduleRest, userId: OWNER });
                        });
                    }),
            );

            expect(calls).toBe(INDEX_STEPS_PER_ACTION);
            expect(await complete()).toBe(false);
        });

        describe("a scheduled step", () => {
            const stateOf = async () => await run(async (context) => await context.db.groupChatSkillIndex.findFirst({ where: { userId: OWNER } }));
            const withRoutingOff = async (body: () => Promise<void>) => {
                const workerEnv = env as Record<string, unknown>;

                Object.assign(workerEnv, { ENVIRONMENT: "development", SHARD_ROUTING: "off" });

                try {
                    await body();
                } finally {
                    delete workerEnv.ENVIRONMENT;
                    delete workerEnv.SHARD_ROUTING;
                }
            };

            it("advances the index of the owner it names with shard routing off, where the job lands on the root shard", async () => {
                await manyChats(THREADS_PER_STEP * 2 + 1);

                await withRoutingOff(async () => {
                    await runInShard(
                        ROOT_SHARD_KEY,
                        async () => await run(async (context) => await context.runMutation(runGroupSkillIndexStep, { cursor: null, userId: OWNER })),
                    );
                });

                expect(await stateOf()).toMatchObject({ cursor: expect.any(String) });
                expect(await stateOf()).not.toHaveProperty("completedAt", expect.any(Number));
            });

            it("stands down on the root shard when shard routing is on, where the owner's rows are not", async () => {
                await manyChats(3);
                await runInShard(
                    ROOT_SHARD_KEY,
                    async () => await run(async (context) => await context.runMutation(runGroupSkillIndexStep, { cursor: null, userId: OWNER })),
                );

                expect(await stateOf()).toBeNull();
            });

            it("stands down on another owner's shard", async () => {
                await manyChats(3);
                await runInShard(
                    "someone-else",
                    async () => await run(async (context) => await context.runMutation(runGroupSkillIndexStep, { cursor: null, userId: OWNER })),
                );

                expect(await stateOf()).toBeNull();
            });

            it("still walks for the shard's own owner when an older build scheduled it with no owner", async () => {
                await manyChats(3);
                await runInShard(OWNER, async () => await run(async (context) => await context.runMutation(runGroupSkillIndexStep, { cursor: null })));

                expect(await stateOf()).toMatchObject({ completedAt: expect.any(Number) });
            });
        });

        it("writes no index state on a shard that is not the owner's", async () => {
            await manyChats(3);

            await expect(
                run(async (context) => await runInShard("someone-else", async () => await context.runMutation(advanceIndex, { userId: OWNER }))),
            ).rejects.toThrow("owner's shard");

            const state = await run(async (context) => await context.db.groupChatSkillIndex.findFirst({ where: { userId: OWNER } }));

            expect(state).toBeNull();
        });

        it("walks a single page of a larger owner's threads and leaves the rest", async () => {
            await manyChats(THREADS_PER_STEP * 5 + 1);
            await advance();

            const state = await run(async (context) => await context.db.groupChatSkillIndex.findFirst({ where: { userId: OWNER } }));

            expect(state?.completedAt).toBeUndefined();
            expect(state?.cursor).toBeTruthy();
        });

        it("restarts from the first page when the stored cursor is no longer readable", async () => {
            await manyChats(THREADS_PER_STEP - 1);
            await run(async (context) => await context.db.insert("groupChatSkillIndex", { cursor: "not-a-cursor", userId: OWNER }));
            await advance();

            expect(await complete()).toBe(true);
        });

        it("does nothing for an owner whose index is complete", async () => {
            await sweep();
            await advance();

            expect(await complete()).toBe(true);
        });
    });
});
