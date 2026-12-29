import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { inBatches } from "../lib/id-batches";
import { MAX_ENABLED_SKILLS } from "./constants";

/**
 * Skill rows read at once. A row may hold up to 2 MB (a stored `.global()` value cannot be larger), so a batch is at most two rows: the
 * reader never has more than one small batch past its budget.
 */
const SKILLS_PER_READ = 2;

const encoder = new TextEncoder();

/**
 * The skills `userId` wrote and has switched on, any source: the rows a coding agent on their own computer may be told
 * (`acp/lib/host-context-send.ts`). A skill linked from someone else (a marketplace install, one an organization shared) is not
 * returned, because its text is not the caller's. Never `getEnabledSkillsForSystemPrompt`, which returns those too.
 *
 * Each `.global()` row is charged whole against the transaction's 32 MiB read limit, and 50 rows of 2 MB are three times that. So the
 * rows are read a batch at a time and counted by their stored size: once `budgetBytes` is passed the read stops and returns `null`
 * (the caller then goes without guidance), so what is left is for the rest of the transaction. Rows and links come from the primary: the
 * caller decides what an agent is told from them, and a replica that has not seen a skill's last edit must not make it look unchanged.
 *
 * `chosen` narrows them to the person's choice for the chat's project (`projects/run-skill-choice.ts`); `null` = no choice.
 */
export const ownEnabledSkills = async (
    ctx: MutationCtx | QueryCtx,
    userId: string,
    budgetBytes: number,
    chosen: string[] | null = null,
): Promise<Doc<"skills">[] | null> => {
    // A choice can hold more ids than one statement binds.
    const pages = await Promise.all(
        (chosen ? inBatches(chosen as Id<"skills">[]) : [undefined]).map(
            async (ids) =>
                await ctx.db.userSkills.findMany({
                    consistency: "primary",
                    limit: MAX_ENABLED_SKILLS,
                    where: { enabled: true, userId, ...(ids && { skillId: { in: ids } }) },
                }),
        ),
    );
    const links = pages.flatMap(({ page }) => page).slice(0, MAX_ENABLED_SKILLS);
    const found: Doc<"skills">[] = [];
    let read = 0;

    for (let start = 0; start < links.length; start += SKILLS_PER_READ) {
        const ids = links.slice(start, start + SKILLS_PER_READ).map((link) => link.skillId);
        const { page } = await ctx.db.skills.findMany({ consistency: "primary", where: { _id: { in: ids }, userId } });

        for (const skill of page) {
            read += encoder.encode(JSON.stringify(skill)).byteLength;
        }

        if (read > budgetBytes) {
            return null;
        }

        found.push(...page);
    }

    return found;
};
