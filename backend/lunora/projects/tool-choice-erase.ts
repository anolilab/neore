import type { MutationCtx } from "../_generated/server";
import { saveUserSettings } from "../auth/lib/preference-writes";

/**
 * Removes a person's own choice of servers for a project (`projects/tool-choice.ts`): used when the project is deleted, for its owner,
 * whose settings live on the shard that deletes it. Another member's entry sits on their own shard and stays until they reset it or
 * make room at the cap. It names a project that no longer exists, so a run never reads it (a run reads the choice for its chat's
 * project), and the app proxy's check for a call that names no chat skips entries of projects the person can no longer read
 * (`hasProjectToolChoice`), so it blocks nothing.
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
