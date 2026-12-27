/**
 * Removing a deleted organization's teams, queued from better-auth's delete route (`auth.ts`): each team with its members and its model
 * settings. Safe to run twice: a second run finds nothing.
 *
 * The queue is only the prompt path; a run that did not reach the end schedules the next page itself.
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { MutationCtx } from "../_generated/server";
import { internalMutation } from "../_generated/server";
import { enqueueJob } from "../lib/job-queue";
import { logger } from "../lib/logger";
import { ROOT_SHARD_KEY } from "../lib/shard-context";

const teamsLogger = logger.scope("organization-teams");

/** Teams one run takes, and the members of one team it deletes: the rows are audited, so each delete is two `.global()` statements. */
const TEAMS_PER_RUN = 5;
const MEMBERS_PER_TEAM = 20;

/** Deletes a team's settings, its members and then the team. `true` while the team still has members left for another run. */
export const eraseTeamRows = async (ctx: Pick<MutationCtx, "db">, teamId: string): Promise<boolean> => {
    const { page: members } = await ctx.db.teamMember.findMany({ limit: MEMBERS_PER_TEAM, where: { teamId } });

    for (const member of members) {
        await ctx.db.delete("teamMember", member._id);
    }

    if (members.length >= MEMBERS_PER_TEAM) {
        return true;
    }

    const { page: settings } = await ctx.db.teamSettings.findMany({ where: { teamId } });

    for (const row of settings) {
        await ctx.db.delete("teamSettings", row._id);
    }

    await ctx.db.delete("team", ctx.db.asId("team", teamId));

    return false;
};

export const deleteOrganizationTeams = internalMutation
    .input({ organizationId: v.string() })
    .output(v.null())
    .mutation(async ({ args: { organizationId }, ctx }) => {
        const { page: teams } = await ctx.db.team.findMany({ limit: TEAMS_PER_RUN, where: { organizationId } });
        let more = teams.length >= TEAMS_PER_RUN;

        for (const team of teams) {
            more = (await eraseTeamRows(ctx, team._id as string)) || more;
        }

        // Settings of a team that was deleted on its own before this run, or never had a row of its own, are found by organization.
        const { page: loose } = await ctx.db.teamSettings.findMany({ limit: TEAMS_PER_RUN, where: { organizationId } });

        for (const row of loose) {
            await ctx.db.delete("teamSettings", row._id);
        }

        if (more || loose.length >= TEAMS_PER_RUN) {
            await ctx.scheduler.runAfter(0, internal.auth.organization_teams_erase.deleteOrganizationTeams, { organizationId });
        }

        return null;
    });

/** Queue the removal of a deleted organization's teams. Never throws. */
export const queueOrganizationTeamsErase = async (organizationId: string): Promise<void> => {
    try {
        await enqueueJob(internal.auth.organization_teams_erase.deleteOrganizationTeams, { organizationId }, { shardKey: ROOT_SHARD_KEY });
    } catch (error) {
        teamsLogger.error("Queueing an organization's team removal failed", { error, organizationId });
    }
};
