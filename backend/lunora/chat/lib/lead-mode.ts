import { internal } from "../../_generated/internal";
import type { Id } from "../../_generated/dataModel";
import type { ActionCtx } from "../../_generated/server";

/**
 * `supervised` when the chat a sub-agent's run answers to is, or one above it (`modeOfThread`), else `null`: a wider mode of that chat is
 * the person's to use while they are in it, and never reaches a run nobody watches. A failed read fails closed.
 */
export const readLeadMode = async (
    ctx: Pick<ActionCtx, "runQuery">,
    { organizationId, threadId, userId }: { organizationId: string | null; threadId: string | undefined; userId: string },
): Promise<"supervised" | null> => {
    if (threadId === undefined) {
        return null;
    }

    try {
        const { mode } = await ctx.runQuery(internal.chat.tool_permissions.getThreadPermissionMode, {
            ...(organizationId && { organizationId }),
            threadId: threadId as Id<"threads">,
            userId,
        });

        return mode === "supervised" ? "supervised" : null;
    } catch (error) {
        console.warn("[sub-agent] the lead chat's permission mode is unavailable, using supervised", error);

        return "supervised";
    }
};
