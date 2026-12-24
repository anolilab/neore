import type { MutationCtx } from "../_generated/server";
import { saveUserSettings } from "../auth/lib/preference-writes";

/**
 * Removes a person's own choice of servers for a project (`projects/tool-choice.ts`): used when the project is deleted, for its owner,
 * whose settings live on the shard that deletes it. Another member's entry sits on their own shard and stays until they reset it or
 * make room at the cap. It names a project that no longer exists, so a chat run never reads it (it reads the choice for its chat's
 * project), and the app proxy's check for a call that names no chat skips entries of projects the person can no longer read
 * (`hasProjectToolChoice`), so it blocks nothing.
 *
 * An absent choice therefore cannot tell "never made" from "erased with the project": a run whose project the SERVER named (a task's)
 * asks `getProjectToolKeys` with `mustExist`, and gets no external server when the project is gone.
 */
export const eraseProjectToolChoiceOf = async (ctx: Pick<MutationCtx, "db">, userId: string, projectId: string): Promise<void> => {
    const settings = await ctx.db.userSettings.findFirst({ where: { userId } });
    const choices = settings?.projectToolChoices;

    if (!settings || !choices || !Object.hasOwn(choices, projectId)) {
        return;
    }

    await saveUserSettings(
        ctx.db,
        settings,
        userId,
        { projectToolChoices: Object.fromEntries(Object.entries(choices).filter(([key]) => key !== projectId)) },
        null,
    );
};
