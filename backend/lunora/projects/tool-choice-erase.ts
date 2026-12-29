import type { MutationCtx } from "../_generated/server";
import { saveUserSettings } from "../auth/lib/preference-writes";

/**
 * Removes a person's own choices of servers and of skills for a project (`projects/tool-choice.ts`, `projects/skill-choice.ts`):
 * used when the project is deleted, for its owner, whose settings live on the shard that deletes it. Another member's entry sits on their
 * own shard and stays until they reset it or make room at the cap. It names a project that no longer exists, so a chat run never reads it (it reads the choice for its chat's
 * project), and the app proxy's check for a call that names no chat skips entries of projects the person can no longer read
 * (`hasProjectToolChoice`), so it blocks nothing.
 *
 * An absent choice therefore cannot tell "never made" from "erased with the project": a run whose project the SERVER named (a task's)
 * asks `getProjectToolKeys` with `mustExist`, and gets no external server when the project is gone.
 */
export const eraseProjectChoicesOf = async (ctx: Pick<MutationCtx, "db">, userId: string, projectId: string): Promise<void> => {
    const settings = await ctx.db.userSettings.findFirst({ where: { userId } });
    const without = (choices: Record<string, string[]> | undefined): Record<string, string[]> | undefined =>
        choices && Object.hasOwn(choices, projectId) ? Object.fromEntries(Object.entries(choices).filter(([key]) => key !== projectId)) : undefined;
    const projectSkillChoices = without(settings?.projectSkillChoices);
    const projectToolChoices = without(settings?.projectToolChoices);

    if (settings && (projectSkillChoices || projectToolChoices)) {
        await saveUserSettings(ctx.db, settings, userId, { projectSkillChoices, projectToolChoices }, null);
    }
};
