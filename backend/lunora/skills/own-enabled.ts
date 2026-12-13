import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { MAX_ENABLED_SKILLS } from "./constants";

/**
 * The skills `userId` wrote and has switched on, any source: the rows a coding agent on their own computer may be told
 * (`acp/lib/host-context-send.ts`). A skill linked from someone else (a marketplace install, one an organization shared) is not
 * returned, because its text is not the caller's. Never `getEnabledSkillsForSystemPrompt`, which returns those too.
 *
 * One read of the caller's enabled links (at most {@link MAX_ENABLED_SKILLS}) and one of the skill rows, each `.global()` row charged whole,
 * from the primary: the caller decides what an agent is told from them, and a replica that has not seen a skill's last edit must not make it
 * look unchanged.
 */
export const ownEnabledSkills = async (ctx: MutationCtx | QueryCtx, userId: string): Promise<Doc<"skills">[]> => {
    const { page: links } = await ctx.db.userSkills.findMany({ limit: MAX_ENABLED_SKILLS, where: { enabled: true, userId } });

    if (links.length === 0) {
        return [];
    }

    const { page } = await ctx.db.skills.findMany({ consistency: "primary", where: { _id: { in: links.map((link) => link.skillId) }, userId } });

    return page;
};
