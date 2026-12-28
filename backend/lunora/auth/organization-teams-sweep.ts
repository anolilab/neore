/**
 * The teams, and the model settings of teams, that outlived what they belonged to (`docs/agents/orphan-sweeps.md`):
 *
 * - a team whose organization is gone, with its members and settings: left by organizations deleted before the removal that
 *   `organization-teams-erase.ts` queues, or by a queue message that never arrived;
 * - a team's settings whose team is gone while the organization lives: left by a team deleted on its own before `team.ts#deleteTeam` took them.
 *
 * Daily on the root shard (`crons.ts`), a page of one table a run, the next page scheduled by the run itself. It counts and only counts, until
 * `ORPHAN_TEAMS_SWEEP_DELETE` is `true` or `1`; the switch is read at every page, so turning it off stops a pass at the next one. The parent is
 * absent from the primary or the row is kept, and it is read again right before a team goes. Nothing younger than a day is touched.
 *
 * Not an erasure file (`gdpr/erasure-coverage.guard.test.ts`): what it reaches is not what the erasure of an account covers.
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { MutationCtx } from "../_generated/server";
import { internalMutation } from "../_generated/server";
import { orphanTeamsSweepDeletes } from "../env";
import type { OrphanCounts } from "../lib/orphan-sweep";
import { absentFrom, emptyCounts, logCounts, oldEnough, parentState, vOrphanCounts, withOrphan } from "../lib/orphan-sweep";
import { logger } from "../lib/logger";
import { MAX_LENGTH } from "../lib/validators";
import { eraseTeamRows } from "./organization-teams-erase";

const sweepLogger = logger.scope("organization-teams-sweep");

/** Rows a counting run reads: only reads, so a page of this size is three statements. */
const COUNT_PAGE = 25;

/** Teams and settings a deleting run reads. A team goes a run: its members are up to 20 audited deletes, two statements each. */
const DELETE_PAGE = 5;

type SweptTable = "team" | "teamSettings";

const presentOrganizations = async (db: MutationCtx["db"], ids: ReadonlyArray<string>): Promise<ReadonlySet<string>> => {
    const { page } = await db.organization.findMany({
        consistency: "primary",
        limit: ids.length,
        where: { _id: { in: ids.map((id) => db.asId("organization", id)) } },
    });

    return new Set(page.map((row) => row._id as string));
};

const presentTeams = async (db: MutationCtx["db"], ids: ReadonlyArray<string>): Promise<ReadonlySet<string>> => {
    const { page } = await db.team.findMany({ consistency: "primary", limit: ids.length, where: { _id: { in: ids.map((id) => db.asId("team", id)) } } });

    return new Set(page.map((row) => row._id as string));
};

const distinctIds = (values: ReadonlyArray<string>): string[] => [...new Set(values)];

const readFailed = (what: string) => (error: unknown) => {
    sweepLogger.error(`Reading ${what} during the teams sweep failed; the rows of the page are kept`, { error });
};

/** A row's parents asked about again, by themselves: `orphan` when either is absent, `unreadable` when one could not be read and none is absent. */
const askAgain = async (db: MutationCtx["db"], row: { organizationId: string; teamId?: string }): Promise<"keep" | "orphan" | "unreadable"> => {
    const organization = await parentState(row.organizationId, async (ids) => await presentOrganizations(db, ids), readFailed("an organization"));

    if (organization === "absent") {
        return "orphan";
    }

    const team = row.teamId === undefined ? "present" : await parentState(row.teamId, async (ids) => await presentTeams(db, ids), readFailed("a team"));

    if (team === "absent") {
        return "orphan";
    }

    return organization === "unreadable" || team === "unreadable" ? "unreadable" : "keep";
};

export const sweepOrphanedOrganizationTeams = internalMutation
    .input({
        /** The same page again: a team was erased from it, so its rows are not counted a second time. */
        again: v.optional(v.boolean()),
        counts: v.optional(vOrphanCounts),
        cursor: v.optional(v.string().max(MAX_LENGTH.cursor)),
        table: v.optional(v.union(v.literal("team"), v.literal("teamSettings"))),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const table: SweptTable = args.table ?? "team";
        const deleting = orphanTeamsSweepDeletes();
        const limit = deleting ? DELETE_PAGE : COUNT_PAGE;
        const read = {
            ...(args.cursor !== undefined && { cursor: args.cursor }),
            consistency: "primary" as const,
            limit,
        };
        const page = table === "team" ? await ctx.db.team.findMany(read) : await ctx.db.teamSettings.findMany(read);
        const rows: ReadonlyArray<{ _creationTime: number; _id: string; organizationId: string; teamId?: string }> = page.page.map((row) => {
            return {
                _creationTime: row._creationTime,
                _id: row._id as string,
                organizationId: row.organizationId,
                ...("teamId" in row && { teamId: row.teamId }),
            };
        });
        let counts: OrphanCounts = args.counts ?? emptyCounts();

        if (args.again !== true) {
            counts = { ...counts, examined: counts.examined + rows.length };
        }

        const absentOrganizations = await absentFrom(
            distinctIds(rows.map((row) => row.organizationId)),
            async (ids) => await presentOrganizations(ctx.db, ids),
            readFailed("the organizations"),
        );
        const absentTeams =
            table === "teamSettings"
                ? await absentFrom(
                      distinctIds(rows.flatMap((row) => (row.teamId === undefined ? [] : [row.teamId]))),
                      async (ids) => await presentTeams(ctx.db, ids),
                      readFailed("the teams"),
                  )
                : new Set<string>();
        let again = false;

        if (absentOrganizations === undefined || absentTeams === undefined) {
            counts = { ...counts, skipped: counts.skipped + rows.length };
        } else {
            for (const row of rows) {
                const orphan = absentOrganizations.has(row.organizationId) || (row.teamId !== undefined && absentTeams.has(row.teamId));

                if (!orphan || !oldEnough(row._creationTime, ctx.now)) {
                    continue;
                }

                if (!deleting) {
                    counts = withOrphan(counts, row._creationTime);

                    continue;
                }

                // Asked again by themselves, right before: a page that came back short must not cost a live organization its team.
                const asked = await askAgain(ctx.db, row);

                if (asked === "unreadable") {
                    counts = { ...counts, skipped: counts.skipped + 1 };

                    continue;
                }

                if (asked === "keep") {
                    continue;
                }

                if (table === "team") {
                    // One team a run, its members first: what is left of it is on the same page of the next run, and counted when it is gone.
                    if (!(await eraseTeamRows(ctx, row._id))) {
                        counts = withOrphan(counts, row._creationTime);
                    }

                    again = true;

                    break;
                }

                counts = withOrphan(counts, row._creationTime);
                await ctx.db.delete("teamSettings", ctx.db.asId("teamSettings", row._id));
            }
        }

        // Not named `next`: the erasure guard follows calls by name, and a middleware of `gdpr/functions.ts` calls `next()`.
        const schedulePage = async (state: { again?: boolean; counts?: OrphanCounts; cursor?: string; table: SweptTable }): Promise<void> => {
            await ctx.scheduler.runAfter(0, internal.auth.organization_teams_sweep.sweepOrphanedOrganizationTeams, state);
        };

        if (again) {
            await schedulePage({ again: true, counts, ...(args.cursor !== undefined && { cursor: args.cursor }), table });

            return null;
        }

        if (!page.isDone && page.continueCursor) {
            await schedulePage({ counts, cursor: page.continueCursor, table });

            return null;
        }

        logCounts(sweepLogger, table, counts, ctx.now);

        if (table === "team") {
            await schedulePage({ table: "teamSettings" });
        }

        return null;
    });
