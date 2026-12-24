/** The issues a chat is about, as its owner reads them and takes one off (`threadIssueLinks`, written by `issue-links.ts`). */
import { LunoraError, v } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import { threadGateOutcome } from "../chat/lib/thread-gate";
import { authMutation, authQuery, rateLimit } from "../lib/crpc";
import { isThreadLocked } from "../lib/thread-lock";
import { MAX_LENGTH } from "../lib/validators";
import { issueLinksOfThread } from "./issue-links";
import { issueReferenceOf } from "./issue-reference";

/** The caller's issue links of one of their threads, oldest first. A locked chat's links are its content: they need the passcode proof. */
export const listForThread = authQuery
    .input({ threadId: v.string().max(MAX_LENGTH.id), unlockProof: v.optional(v.string().max(MAX_LENGTH.short)) })
    .output(v.array(v.object({ id: v.id("threadIssueLinks"), reference: v.string(), url: v.string() })))
    .query(async ({ args: { threadId, unlockProof }, ctx }) => {
        const { userId } = ctx.user;
        const thread = await ctx.db.get("threads", threadId as Id<"threads">);

        if (
            thread?.userId !== userId ||
            (isThreadLocked(thread) && (await threadGateOutcome(ctx, { level: "read", threadId: threadId as Id<"threads">, unlockProof, userId })) !== "ok")
        ) {
            return [];
        }

        const links = await issueLinksOfThread(ctx, userId, threadId as Id<"threads">);

        return links.map((link) => {
            return { id: link._id, reference: issueReferenceOf(link), url: link.url };
        });
    });

/** Takes one issue off a chat. */
export const removeLink = authMutation
    .input({ linkId: v.id("threadIssueLinks") })
    .use(rateLimit("sourceControl/write"))
    .output(v.null())
    .mutation(async ({ args: { linkId }, ctx }) => {
        const link = await ctx.db.get("threadIssueLinks", linkId);

        if (link?.userId !== ctx.user.userId) {
            throw new LunoraError("NOT_FOUND", "That issue link is not there");
        }

        await ctx.db.delete("threadIssueLinks", linkId);
        ctx.log.event("source_control.remove_issue_link", { tracker: link.tracker });

        return null;
    });
