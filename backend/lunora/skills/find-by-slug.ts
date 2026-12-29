/**
 * Which skill a slash command names for a person. Kept apart from `executor.ts`, which pulls in the bot and tool modules, so the
 * `createAgent` tool (itself one of those tools) can ask without an import cycle.
 */
import type { Doc } from "../_generated/dataModel";
import type { QueryCtx as QueryContext } from "../_generated/server";
import type { SkillAccessSubject } from "./access";
import { canReadSkill } from "./access";
import { MAX_ENABLED_SKILLS } from "./constants";
import { readSkillsByIds } from "./read-by-ids";

const findInstalledSkillBySlug = async (context: QueryContext, subject: SkillAccessSubject, skillSlug: string): Promise<Doc<"skills"> | null> => {
    const installed = await context.db
        .query("userSkills")
        .withIndex("by_user_and_enabled", (query) => query.eq("userId", subject.userId).eq("enabled", true))
        .take(MAX_ENABLED_SKILLS);
    const skills = await readSkillsByIds(
        context,
        installed.map((userSkill) => userSkill.skillId),
    );

    return skills.find((skill): skill is Doc<"skills"> => skill !== null && skill.slug === skillSlug && canReadSkill(skill, subject)) ?? null;
};

/**
 * Skills shared with the caller's active organization by someone else. Sharing
 * only makes them visible: each member opts IN by enabling one, which writes a
 * `userSkills` row. Used to find a shared skill by slug, so invoking one that is
 * not enabled yet says so instead of "not found".
 */
const getOrganizationSharedSkills = async (context: QueryContext, subject: SkillAccessSubject): Promise<Doc<"skills">[]> => {
    if (!subject.organizationId) {
        return [];
    }

    const { page } = await context.db.skills.findMany({
        limit: MAX_ENABLED_SKILLS,
        where: { organizationId: subject.organizationId, visibility: "organization" },
    });

    // `canReadSkill` re-checks rather than trusting the `where`, and drops the
    // caller's own skills, which reach the prompt through their own row.
    return page.filter((skill) => skill.userId !== subject.userId && canReadSkill(skill, subject));
};

/**
 * The skill `/<skillSlug>` names for this caller, or `null`. Precedence: the
 * caller's own skill, then an installed marketplace skill, then one shared with
 * their active organization. Installation alone is not access — the owner may
 * have made it private since — so `canReadSkill` re-checks every candidate.
 */
export const findSkillBySlug = async (
    context: QueryContext,
    userId: string,
    skillSlug: string,
    organizationId?: string | null,
): Promise<Doc<"skills"> | null> => {
    const subject: SkillAccessSubject = { organizationId, userId };
    const ownSkill = await context.db.skills.findFirst({ where: { slug: skillSlug, userId } });

    if (ownSkill) {
        return ownSkill;
    }

    const installed = await findInstalledSkillBySlug(context, subject, skillSlug);

    if (installed) {
        return installed;
    }

    const shared = await getOrganizationSharedSkills(context, subject);

    return shared.find((candidate) => candidate.slug === skillSlug) ?? null;
};
