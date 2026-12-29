import type { Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { readRunProjectId } from "./run-project";

/**
 * The skills a person chose for the project(s) of a run (`projects/skill-choice.ts`): the ids, or `null` for no choice. The project is
 * read from the run's chat (a sub-agent child's lead), and from the task whose sub-agent chain the run is; a skill must be in the list of
 * both when both have one.
 *
 * A convenience, not a permission: it keeps a project's chats to the skills that matter there, and no check may rely on it. So, unlike the
 * choice of servers, a chat or project that cannot be found leaves every skill, as without a choice.
 */
export const readRunSkillChoice = async (
    ctx: QueryCtx,
    { taskId, threadId, userId }: { taskId?: string; threadId?: string; userId: string },
): Promise<string[] | null> => {
    const taskRowId = taskId === undefined ? null : ctx.db.normalizeId("tasks", taskId);
    const [chatProject, task] = await Promise.all([
        threadId === undefined ? null : readRunProjectId(ctx, threadId).catch(() => null),
        taskRowId ? ctx.db.get("tasks", taskRowId as Id<"tasks">) : null,
    ]);
    const projectIds = [...new Set([chatProject, task?.userId === userId ? task.projectId : null])].filter((id) => typeof id === "string");

    if (projectIds.length === 0) {
        return null;
    }

    const settings = await ctx.db.userSettings.findFirst({ consistency: "primary", where: { userId } });
    const [first, ...others] = projectIds.flatMap((id) => {
        const chosen = settings?.projectSkillChoices?.[id];

        return chosen ? [chosen] : [];
    });

    return first ? first.filter((id) => others.every((list) => list.includes(id))) : null;
};
