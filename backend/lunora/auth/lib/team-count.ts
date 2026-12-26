import type { MutationCtx } from "../../_generated/server";

/**
 * Re-derive `team.memberCount` from the rows.
 *
 * better-auth 1.7.3 reserves team seats against that counter, and our
 * mutations write `teamMember` directly rather than through its adapter, so they
 * must keep it true. Recounting rather than incrementing keeps a lost race from
 * compounding. better-auth's own sync only ever RAISES the counter, so a removal
 * here that left it high would never be corrected.
 */
export const syncTeamMemberCount = async (context: Pick<MutationCtx, "db">, teamId: string): Promise<void> => {
    const { page: members } = await context.db.teamMember.findMany({ where: { teamId } });

    await context.db.patch("team", context.db.asId("team", teamId), { memberCount: members.length });
};
