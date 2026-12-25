/**
 * A turn the agent began itself, between two prompts (`apps/desktop/src/acp/own-turn.ts`): its post says `ownTurn`, and a divider stands where a
 * prompt would (`agent/own-turn-shape.ts`), so what the agent did and asked is in the chat and no message is put in the person's mouth.
 */
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { resolveLeafRow } from "../../agent/branch-rows";
import { addMessagesHandler } from "../../agent/messages";
import { ownTurnRowContent } from "../../agent/own-turn-shape";

/** Writes the divider at the end of the displayed path and returns its id, which the turn's reply is saved under. */
export const appendOwnTurnRow = async (ctx: MutationCtx, thread: Doc<"threads">, session: Doc<"acpSessions">): Promise<Id<"messages"> | undefined> => {
    // In a branched thread a system row is not hung under the displayed leaf by default, so it is named here.
    const leaf = thread.activeLeafMessageId ? await resolveLeafRow(ctx, thread._id, thread.activeLeafMessageId) : null;
    const { messages } = await addMessagesHandler(ctx, {
        failPendingSteps: false,
        ...(leaf && { parentMessageId: leaf._id }),
        messages: [{ ...ownTurnRowContent({ agentLabel: session.agentLabel }), status: "success" }],
        threadId: thread._id,
        userId: session.userId,
    });

    return messages[0]?._id as Id<"messages"> | undefined;
};

/**
 * Whether an admin acting as the person began the work the agent goes on with: its own turn then calls nothing with the person's accounts either
 * (`acp/connected-servers.ts` reads the chat's newest turn).
 */
export const followsImpersonatedTurn = async (ctx: MutationCtx, threadId: Id<"threads">): Promise<boolean> => {
    const before = await ctx.db.persistentStreams.findFirst({ orderBy: [{ _creationTime: "desc" }], where: { producer: "host", threadId } });

    return before?.hostImpersonated === true;
};
