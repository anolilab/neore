/**
 * Deleting a skill removes its revision history a page at a time: one mutation never reads a whole long history, and a follow-up
 * job removes the rest.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import schema from "../schema";
import { deleteUserHistoryPage, eraseSkillsForUser } from "./gdpr";
import { deleteSkillRows, HISTORY_PAGE, purgeSkillHistory } from "./functions";

const OWNER = "owner-a";
const REVISIONS = HISTORY_PAGE * 2 + 5;

describe("deleting a skill with a long history", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(() => {
        harness = lunoraTest(schema as never);
    });

    afterEach(() => {
        harness.close();
    });

    const seed = async () =>
        await harness.run(async (context: any) => {
            const skillId = await context.db.insert("skills", {
                description: "d",
                instructions: "i",
                name: "Long",
                slug: "long",
                source: { type: "editor" },
                userId: OWNER,
            });

            for (let version = 1; version <= REVISIONS; version += 1) {
                await context.db.insert("skillHistory", { changeType: "edit", createdAt: version, instructions: "i", skillId, userId: OWNER, version });
            }

            return skillId;
        });

    const historyOf = async (skillId: string) =>
        await harness.run(async (context: any) => {
            const { page } = await context.db.skillHistory.findMany({ where: { skillId } });

            return page.length;
        });

    it("deletes one page with the skill and leaves the rest to the follow-up job", async () => {
        const skillId = await seed();

        await harness.run(async (context: any) => await deleteSkillRows(context, skillId, OWNER));

        const skill = await harness.run(async (context: any) => await context.db.skills.findFirst({ where: { _id: skillId } }));

        expect(skill).toBeNull();
        expect(await historyOf(skillId)).toBe(REVISIONS - HISTORY_PAGE);
    });

    it("deletes no revision itself when the history is deferred, and the job removes them all", async () => {
        const skillId = await seed();

        await harness.run(async (context: any) => await deleteSkillRows(context, skillId, OWNER, { deferHistory: true }));

        expect(await historyOf(skillId)).toBe(REVISIONS);

        for (let run = 0; run < 5 && (await historyOf(skillId)) > 0; run += 1) {
            await harness.run(async (context: any) => await context.runMutation(purgeSkillHistory, { skillId }));
        }

        expect(await historyOf(skillId)).toBe(0);
    });

    it("ends with no history left once the follow-up job has run until it is done", async () => {
        const skillId = await seed();

        await harness.run(async (context: any) => await deleteSkillRows(context, skillId, OWNER));

        for (let run = 0; run < 5 && (await historyOf(skillId)) > 0; run += 1) {
            await harness.run(async (context: any) => await context.runMutation(purgeSkillHistory, { skillId }));
        }

        expect(await historyOf(skillId)).toBe(0);
    });

    it("deletes at most ten revisions per mutation, which a near-1-MiB revision needs to stay under the shard's read limit", () => {
        expect(HISTORY_PAGE).toBeLessThanOrEqual(10);
    });

    it("reads and deletes the history page before any global attachment or rating row", async () => {
        const skillId = await seed();
        const order: string[] = [];

        await harness.run(async (context: any) => {
            const watch = (table: string, method: string, label: string) => {
                const target = context.db[table];
                const original = target[method].bind(target);

                target[method] = async (...args: unknown[]) => {
                    order.push(label);

                    return await original(...args);
                };
            };

            watch("skillFiles", "findMany", "files");
            watch("skillRatings", "findMany", "ratings");

            const query = context.db.query.bind(context.db);

            context.db.query = (table: string) => {
                if (table === "skillHistory") {
                    order.push("history");
                }

                return query(table);
            };

            await deleteSkillRows(context, skillId, OWNER);
        });

        expect(order[0]).toBe("history");
        expect(order).toContain("files");
    });

    it("deletes a short history entirely in the one call", async () => {
        const skillId = await harness.run(async (context: any) => {
            const id = await context.db.insert("skills", {
                description: "d",
                instructions: "i",
                name: "Short",
                slug: "short",
                source: { type: "editor" },
                userId: OWNER,
            });

            await context.db.insert("skillHistory", { changeType: "create", createdAt: 1, instructions: "i", skillId: id, userId: OWNER, version: 1 });

            return id;
        });

        await harness.run(async (context: any) => await deleteSkillRows(context, skillId, OWNER));

        expect(await historyOf(skillId)).toBe(0);
    });

    it("deletes the skill row last, after the caller's own global write", async () => {
        const skillId = await seed();
        const order: string[] = [];

        await harness.run(async (context: any) => {
            const remove = context.db.delete.bind(context.db);

            context.db.delete = async (table: string, id: string) => {
                order.push(table);

                return await remove(table, id);
            };

            await deleteSkillRows(context, skillId, OWNER, {
                beforeSkillDelete: async () => {
                    order.push("caller");
                },
            });
        });

        expect(order.slice(-2)).toStrictEqual(["caller", "skills"]);
    });

    it("keeps the skill and its revisions deleted together when the caller's write throws", async () => {
        const skillId = await seed();

        await expect(
            harness.run(async (context: any) => {
                await deleteSkillRows(context, skillId, OWNER, {
                    beforeSkillDelete: async () => {
                        throw new Error("link delete failed");
                    },
                });
            }),
        ).rejects.toThrow("link delete failed");

        expect(await harness.run(async (context: any) => await context.db.skills.findFirst({ where: { _id: skillId } }))).not.toBeNull();
        expect(await historyOf(skillId)).toBe(REVISIONS);
    });

    it("erases a revision of the user whose skill is gone, by its author", async () => {
        const stranded = await harness.run(async (context: any) => {
            const id = await context.db.insert("skills", {
                description: "d",
                instructions: "i",
                name: "Gone",
                slug: "gone",
                source: { type: "editor" },
                userId: OWNER,
            });

            await context.db.insert("skillHistory", { changeType: "edit", createdAt: 1, instructions: "secret", skillId: id, userId: OWNER, version: 1 });
            await context.db.delete("skills", id);

            return id;
        });

        await harness.run(async (context: any) => await eraseSkillsForUser(context, OWNER));

        // The by-author page is its own erasure step, not part of the skills sweep.
        expect(await historyOf(stranded)).toBe(1);

        await harness.run(async (context: any) => await deleteUserHistoryPage(context, OWNER));

        expect(await historyOf(stranded)).toBe(0);
    });

    it("pages the by-author revisions: a full page reports more, the last one reports none", async () => {
        const stranded = await harness.run(async (context: any) => {
            const id = await context.db.insert("skills", {
                description: "d",
                instructions: "i",
                name: "Gone",
                slug: "gone",
                source: { type: "editor" },
                userId: OWNER,
            });

            for (let version = 1; version <= 12; version += 1) {
                await context.db.insert("skillHistory", {
                    changeType: "edit",
                    createdAt: version,
                    instructions: "secret",
                    skillId: id,
                    userId: OWNER,
                    version,
                });
            }

            await context.db.delete("skills", id);

            return id;
        });

        expect(await harness.run(async (context: any) => await deleteUserHistoryPage(context, OWNER))).toBe(true);
        expect(await historyOf(stranded)).toBe(2);
        expect(await harness.run(async (context: any) => await deleteUserHistoryPage(context, OWNER))).toBe(false);
        expect(await historyOf(stranded)).toBe(0);
    });

    it("reads the by-author revisions through the author index", async () => {
        const indexes = await harness.run(async (context: any) => {
            const used: string[] = [];
            const spied = {
                db: {
                    delete: context.db.delete.bind(context.db),
                    query: (table: string) => {
                        const query = context.db.query(table);

                        return {
                            withIndex: (name: string, range: unknown) => {
                                used.push(`${table}.${name}`);

                                return query.withIndex(name, range);
                            },
                        };
                    },
                    skillHistory: { findMany: () => Promise.reject(new Error("an unindexed read")) },
                },
            };

            await deleteUserHistoryPage(spied as never, OWNER);

            return used;
        });

        expect(indexes).toStrictEqual(["skillHistory.by_user"]);
    });
});
