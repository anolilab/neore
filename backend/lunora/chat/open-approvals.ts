/**
 * The open requests of ONE of the caller's own chats, for the sidebar's "Review" popover: what the chat's own card shows of each tool
 * approval (tool, server, arguments), so the person can answer without opening the chat. Decided here, not in the client: the chat is
 * the caller's own, not deleted and not locked, and the session is not an admin's acting as them (they answer in the chat or not at
 * all). It reads the saved messages and the pending request rows only, and returns nothing the chat does not already show its owner:
 * `config`, the run's snapshot, never leaves. A request the popover may not answer (a question, a secret card, a sign-in, a
 * sub-agent's, a tool whose card shows more than its arguments, arguments too long to show whole) comes back with no text at all.
 * The answer itself is `respondToToolApproval`, which decides again.
 */
import { LunoraError, v } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import { admitOwnedThread } from "../agent/thread-read-access";
import { authQuery } from "../lib/crpc";
import { isThreadLocked } from "../lib/thread-lock";
import { viewRowsFor } from "./sensitive-terms-store";
import { describeOpenApproval, OPEN_APPROVALS_MAX } from "./lib/open-approvals";
import { latestTurnRows, openRequestsOfLatestTurn } from "./lib/tool-approval-claim";

const vOpenApproval = v.union(
    v.object({ answerable: v.literal(false), approvalId: v.string() }),
    v.object({
        answerable: v.literal(true),
        approvalId: v.string(),
        hidesText: v.boolean(),
        input: v.string(),
        server: v.union(v.string(), v.null()),
        tool: v.string(),
    }),
);

export const getOpenApprovals = authQuery
    .input({ threadId: v.id("threads") })
    .output(
        v.object({
            // False when more than `OPEN_APPROVALS_MAX` were open: the chat holds the rest.
            complete: v.boolean(),
            requests: v.array(vOpenApproval),
            // `locked` and `impersonated` list nothing: the person opens the chat.
            status: v.union(v.literal("ok"), v.literal("locked"), v.literal("impersonated")),
        }),
    )
    .query(async ({ args: { threadId }, ctx }) => {
        const { userId } = ctx.user;
        const thread = await ctx.db.get("threads", threadId);

        // One answer for "missing", "not yours" and "gone".
        if (!thread || thread.userId !== userId || thread.deleted === true || thread.deletingAt !== undefined) {
            throw new LunoraError("NOT_FOUND", "Thread not found");
        }

        if (isThreadLocked(thread)) {
            return { complete: true, requests: [], status: "locked" as const };
        }

        // `respondToToolApproval` accepts an admin acting as the owner, so this read and the client are what hold their answer back.
        if (ctx.user.impersonatedBy) {
            return { complete: true, requests: [], status: "impersonated" as const };
        }

        admitOwnedThread(ctx, thread, userId);

        // The rows as the chat reads them for its owner (`getThreadUIMessages`): a shared chat's masked rows show the owner's own terms.
        const rows = await viewRowsFor(ctx, userId, await latestTurnRows(ctx, thread._id, thread.activeLeafMessageId));
        const open = openRequestsOfLatestTurn(rows);
        const now = Date.now();
        const requests = [];
        let complete = true;

        for (const [approvalId, request] of open) {
            const row = await ctx.db
                .query("toolApprovalRuns")
                .withIndex("by_approvalId", (q) => q.eq("approvalId", approvalId))
                .first();
            const listed = describeOpenApproval(request, row, { now, threadId: thread._id as Id<"threads">, userId });

            if (listed === undefined) {
                continue;
            }

            if (requests.length >= OPEN_APPROVALS_MAX) {
                complete = false;
                break;
            }

            requests.push(listed);
        }

        return { complete, requests, status: "ok" as const };
    });
