/**
 * The sweep of teams that outlived their organization, and of team settings that outlived their team: it counts and keeps every row until its
 * switch is on, reads a parent from the primary and again before a delete, never takes an unreadable parent for an absent one, and leaves
 * what is younger than a day.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";
import { sweepOrphanedOrganizationTeams } from "./organization-teams-sweep";

const { error, info, warn } = vi.hoisted(() => {
    return { error: vi.fn(), info: vi.fn(), warn: vi.fn() };
});

vi.mock("../lib/logger", async (importOriginal) => {
    const original = await importOriginal<typeof import("../lib/logger")>();

    return {
        ...original,
        logger: {
            ...original.logger,
            scope: () => {
                return { debug: () => undefined, error, info, warn };
            },
        },
    };
});

const { handler } = sweepOrphanedOrganizationTeams as unknown as { handler: (context: object, args: object) => Promise<null> };

const DAY_MS = 24 * 3_600_000;
const LIVE = "org-live";
const GONE = "org-gone";

type Context = Record<string, any> & { db: Record<string, any> };

let harness: ReturnType<typeof lunoraTest>;

beforeEach(() => {
    harness = lunoraTest(schema as never);
    info.mockClear();
    warn.mockClear();
    error.mockClear();
    vi.stubEnv("ORPHAN_TEAMS_SWEEP_DELETE", "");
});

afterEach(() => {
    harness.close();
    vi.unstubAllEnvs();
});

const run = async <T>(callback: (ctx: Context) => Promise<T>): Promise<T> => await harness.run(callback as never);

/** Every row is written now; the sweep is run `ageDays` days later, so a row is that old to it. */
const sweepOnce = async (args: object = {}, options: { ageDays?: number; wrap?: (ctx: Context) => Context } = {}): Promise<object[]> => {
    const scheduled: object[] = [];

    await run(async (ctx) => {
        const base = {
            ...ctx,
            now: Date.now() + (options.ageDays ?? 30) * DAY_MS,
            scheduler: {
                runAfter: async (_delay: number, _target: unknown, next: object) => {
                    scheduled.push(next);
                },
            },
        };

        await handler(options.wrap ? options.wrap(base) : base, args);
    });

    return scheduled;
};

/** The whole chain of pages, each as the scheduler would deliver it. */
const sweepAll = async (options: { ageDays?: number; wrap?: (ctx: Context) => Context } = {}): Promise<void> => {
    let queue: object[] = [{}];

    for (let guard = 0; queue.length > 0 && guard < 200; guard += 1) {
        const [first, ...rest] = queue;

        queue = [...rest, ...(await sweepOnce(first, options))];
    }
};

const seedOrganization = async (id: string): Promise<void> => {
    await run(async (ctx) => {
        await ctx.db.insert("organization", { _id: id, createdAt: 1, name: id, slug: id }, { allowExplicitId: true });
    });
};

/** A team of `organizationId` with `members` members and one settings row. */
const seedTeam = async (organizationId: string, members = 1): Promise<string> =>
    await run(async (ctx) => {
        const teamId = (await ctx.db.insert("team", { createdAt: 1, name: "Team", organizationId })) as string;

        for (let index = 0; index < members; index += 1) {
            await ctx.db.insert("teamMember", { teamId, userId: `user-${teamId}-${String(index)}` });
        }

        await ctx.db.insert("teamSettings", { allowedModels: ["model"], organizationId, teamId });

        return teamId;
    });

const counts = async () =>
    await run(async (ctx) => {
        const members = await ctx.db.teamMember.findMany({ where: {} });
        const settings = await ctx.db.teamSettings.findMany({ where: {} });
        const teams = await ctx.db.team.findMany({ where: {} });

        return { members: members.page.length, settings: settings.page.length, teams: teams.page.length };
    });

const counted = (table: string) => info.mock.calls.map((call) => call[1] as Record<string, unknown>).find((data) => data["table"] === table);

describe("the sweep of orphaned teams", () => {
    it("only counts while its switch is off: nothing goes, and the counts name table, rows, orphans and ages", async () => {
        await seedOrganization(LIVE);
        await seedTeam(LIVE);
        await seedTeam(GONE, 2);

        await sweepAll();

        expect(await counts()).toStrictEqual({ members: 3, settings: 2, teams: 2 });
        expect(counted("team")).toMatchObject({ examined: 2, orphans: 1, skipped: 0, table: "team" });
        expect(counted("teamSettings")).toMatchObject({ examined: 2, orphans: 1, skipped: 0, table: "teamSettings" });
        expect(Object.keys(counted("team") ?? {}).toSorted((a, b) => a.localeCompare(b))).toStrictEqual([
            "examined",
            "newestOrphanAgeMs",
            "oldestOrphanAgeMs",
            "orphans",
            "skipped",
            "table",
        ]);
    });

    it("deletes with the switch on: a team of an absent organization with its members and settings, and settings of an absent team of a live one", async () => {
        vi.stubEnv("ORPHAN_TEAMS_SWEEP_DELETE", "true");
        await seedOrganization(LIVE);

        const kept = await seedTeam(LIVE);
        const lonely = await seedTeam(LIVE);

        await seedTeam(GONE, 25);
        await run(async (ctx) => {
            await ctx.db.delete("team", lonely);
        });

        await sweepAll();

        const left = await run(async (ctx) => {
            const settings = await ctx.db.teamSettings.findMany({ where: {} });
            const teams = await ctx.db.team.findMany({ where: {} });

            return {
                settings: settings.page.map((row: { teamId: string }) => row.teamId),
                teams: teams.page.map((row: { _id: string }) => row._id),
            };
        });

        expect(left).toStrictEqual({ settings: [kept], teams: [kept] });
        // The members of a team that was deleted on its own are not the sweep's: the account erasure reaches them by user.
        const remaining = await counts();

        expect(remaining.members).toBe(2);
    });

    it("leaves a row younger than a day, whatever its parent looks like", async () => {
        vi.stubEnv("ORPHAN_TEAMS_SWEEP_DELETE", "true");
        await seedTeam(GONE);

        await sweepAll({ ageDays: 0 });

        expect(await counts()).toStrictEqual({ members: 1, settings: 1, teams: 1 });
        expect(counted("team")).toMatchObject({ orphans: 0 });
    });

    describe("a parent that cannot be read", () => {
        const unreadable = (ctx: Context): Context => {
            const organization = {
                findFirst: async () => {
                    throw new Error("the database timed out");
                },
                findMany: async () => {
                    throw new Error("the database timed out");
                },
            };

            return { ...ctx, db: Object.create(ctx.db, { organization: { value: organization } }) };
        };

        it("is not an absent one: every row of the page is kept and counted as skipped, with the switch on", async () => {
            vi.stubEnv("ORPHAN_TEAMS_SWEEP_DELETE", "true");
            await seedTeam(GONE, 2);

            await sweepAll({ wrap: unreadable });

            expect(await counts()).toStrictEqual({ members: 2, settings: 1, teams: 1 });
            expect(counted("team")).toMatchObject({ examined: 1, orphans: 0, skipped: 1 });
            expect(error).toHaveBeenCalled();
        });

        it("is not an absent one either when only the second read fails: the team stays, and the pass says skipped, not orphans", async () => {
            vi.stubEnv("ORPHAN_TEAMS_SWEEP_DELETE", "true");

            const teamId = await seedTeam(GONE);
            const failsSecondRead = (ctx: Context): Context => {
                let reads = 0;
                const organization = {
                    findFirst: async (options: object) => await ctx.db.organization.findFirst(options),
                    findMany: async (options: object) => {
                        reads += 1;

                        if (reads === 2) {
                            throw new Error("the database timed out");
                        }

                        return await ctx.db.organization.findMany(options);
                    },
                };

                return { ...ctx, db: Object.create(ctx.db, { organization: { value: organization } }) };
            };

            await sweepAll({ wrap: failsSecondRead });

            const { page } = await run(async (ctx) => await ctx.db.team.findMany({ where: { _id: teamId } }));

            expect(page).toHaveLength(1);
            expect(counted("team")).toMatchObject({ orphans: 0, skipped: 1 });
        });

        it("is read again before a team goes: an organization that appears between the page and the delete keeps its team", async () => {
            vi.stubEnv("ORPHAN_TEAMS_SWEEP_DELETE", "true");

            const teamId = await seedTeam(GONE);
            const appearing = (ctx: Context): Context => {
                let reads = 0;
                const organization = {
                    findFirst: async (options: object) => await ctx.db.organization.findFirst(options),
                    findMany: async (options: object) => {
                        reads += 1;

                        // The page says it is absent; by the second look the organization exists.
                        if (reads === 2) {
                            await ctx.db.insert("organization", { _id: GONE, createdAt: 1, name: GONE, slug: GONE }, { allowExplicitId: true });
                        }

                        return await ctx.db.organization.findMany(options);
                    },
                };

                return { ...ctx, db: Object.create(ctx.db, { organization: { value: organization } }) };
            };

            await sweepAll({ wrap: appearing });

            const { page } = await run(async (ctx) => await ctx.db.team.findMany({ where: { _id: teamId } }));

            expect(page).toHaveLength(1);
        });
    });

    it("reads its switch at every page: set back to off, a pass stops deleting at the next page", async () => {
        vi.stubEnv("ORPHAN_TEAMS_SWEEP_DELETE", "true");

        for (let index = 0; index < 7; index += 1) {
            await seedTeam(GONE);
        }

        const next = await sweepOnce();

        const afterFirst = await counts();

        expect(afterFirst.teams).toBe(6);

        vi.stubEnv("ORPHAN_TEAMS_SWEEP_DELETE", "");
        await sweepOnce(next[0]);

        const afterSecond = await counts();

        expect(afterSecond.teams).toBe(6);
    });

    it("warns when the newest orphan is younger than a week, and only informs for an old one", async () => {
        await seedTeam(GONE);

        await sweepAll({ ageDays: 3 });

        expect(warn).toHaveBeenCalledWith(expect.stringContaining("younger than a week"), expect.objectContaining({ orphans: 1, table: "team" }));

        warn.mockClear();
        info.mockClear();
        await sweepAll({ ageDays: 30 });

        expect(warn).not.toHaveBeenCalled();
        expect(counted("team")).toMatchObject({ orphans: 1 });
    });

    it("counts a table of more than a page, from one page to the next", async () => {
        for (let index = 0; index < 30; index += 1) {
            await seedTeam(GONE);
        }

        await sweepAll();

        expect(counted("team")).toMatchObject({ examined: 30, orphans: 30 });
    });
});
