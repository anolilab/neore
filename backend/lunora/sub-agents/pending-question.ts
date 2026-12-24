/**
 * Telling a child's question from its other requests: both are open `tool-approval-request`s on the child's thread, answered
 * by the owner there, but a question is answered with words (`answerAskUser`), not with a decision.
 */
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import type { PendingToolRequest } from "../chat/lib/tool-approval-claim";
import { latestTurnRows, openRequestsOfLatestTurn } from "../chat/lib/tool-approval-claim";
import { ASK_USER_TOOL_NAME } from "../chat/tools/ask-user-constants";

/** Whether an open request is the built-in `askUser` call: a call of an MCP tool of that name carries the server's label. */
export const isQuestionRequest = (request: Pick<PendingToolRequest, "label" | "toolName"> | undefined): boolean =>
    request?.toolName === ASK_USER_TOOL_NAME && request.label === null;

/**
 * What an `awaiting` one-shot run waits on the owner for: a `question` when every request of its own pause is one, an
 * `approval` otherwise (a tool request, or a question beside one). Reads the child's latest turn and the approval row of each
 * open request, as the parent's list does; a child that cannot be read counts as an approval.
 */
export const waitingRunNeeds = async (ctx: Pick<QueryCtx, "db">, run: Doc<"subAgentRuns">): Promise<"approval" | "question"> => {
    const child = run.childThreadId === undefined ? null : await ctx.db.get("threads", run.childThreadId as Id<"threads">);

    if (!child) {
        return "approval";
    }

    const open = openRequestsOfLatestTurn(await latestTurnRows(ctx, child._id, child.activeLeafMessageId));
    const own: PendingToolRequest[] = [];

    for (const [approvalId, request] of open) {
        const row = await ctx.db
            .query("toolApprovalRuns")
            .withIndex("by_approvalId", (q) => q.eq("approvalId", approvalId))
            .first();

        if (row?.threadId === child._id && row.status === "pending" && row.config.subAgentRunId === run._id) {
            own.push(request);
        }
    }

    return own.length > 0 && own.every((request) => isQuestionRequest(request)) ? "question" : "approval";
};
