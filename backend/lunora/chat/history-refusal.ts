/**
 * Why the chat's saved history stops something the model proposed from being stored: text someone else may have written was in what
 * the run read. Shared by the writes of `scheduleFollowUp` and `createAgent`, whose stored text reaches later runs.
 */
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { attachmentTaint, threadHandoffTaint, threadSummaryTaint } from "../agent/thread-summary-taint";
import { mergeTaint } from "../devices/lib/taint";
import { readHistory } from "./follow-up-history";
import { historyProblem } from "./lib/follow-up-context";

export const readHistoryRefusal = async (
    ctx: MutationCtx,
    thread: Doc<"threads">,
    userId: string,
    toolCallId: string,
    promptMessageId: Id<"messages">,
): Promise<string | undefined> => {
    // What the run READ. An approved call runs with no messages (`agent/client/tool-approval.ts`), so the evidence is the thread's
    // saved rows, which the model cannot alter, as of the row the call was proposed in and on the path it read (`readHistory`). A file
    // attached to a message the person sent counts as untrusted text.
    const rows = await readHistory(ctx, thread, toolCallId, promptMessageId);

    if (rows === undefined) {
        return "What this chat held when this was proposed could not be read in full, so it cannot be judged. Ask the person to set it up again in a new chat.";
    }

    // Words someone else typed in this chat (a collaborator of a chat shared for editing, private again since) could have written the
    // request, and the owner's own check of the chat cannot see them: the row names its author (as `quickCheckAllowed` reads it).
    if (rows.some((row) => row.userId !== undefined && row.userId !== userId)) {
        return "Someone else wrote in this chat, and their words could have written the request. Ask the person to set it up in a new chat.";
    }

    const readProblem = historyProblem(
        rows.map((row) => row.message),
        attachmentTaint(rows).length > 0,
    );

    if (readProblem !== undefined) {
        return readProblem;
    }

    // The model's notes of the older turns, and a takeover from a coding agent, were shaped by rows and attachments that are no longer
    // among the messages the tool saw. Read here, when the call is created, so a summary written while the card waited counts too.
    const threadId = thread._id as Id<"threads">;

    return mergeTaint(await threadSummaryTaint(ctx, threadId), await threadHandoffTaint(ctx, threadId)).length > 0
        ? "Earlier parts of this chat were summarised from attached text or content from a page, document or earlier chat. Ask the person to set it up in a new chat."
        : undefined;
};
