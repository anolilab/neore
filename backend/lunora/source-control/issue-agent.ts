/**
 * The issue link an agent may add to its owner's chat (`chat/tools/link-issue.ts`): the same thread rule as its pull request
 * tools (`pr-agent.ts#agentThread`), asked again in the write.
 */
import { v } from "lunorash/server";

import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { internalMutation, internalQuery } from "../_generated/server";
import { CHILD_RUN_TAGS } from "../chat/lib/private-chat";
import { MAX_LENGTH } from "../lib/validators";
import { addIssueLinks, linkedThreadOf } from "./issue-links";
import { issueReferenceOf, readAgentIssueLink } from "./issue-reference";
import { agentThread } from "./pr-agent";

/**
 * The thread of the pull request tools, minus a chat nothing would find the issue by: a temporary one, one being deleted, and
 * a sub-agent's or worker's own.
 */
const issueThread = async (ctx: Pick<QueryCtx, "db">, threadId: string, userId: string): Promise<Doc<"threads"> | null> => {
    const thread = await agentThread(ctx, threadId, userId);

    return thread && !thread.isTemporary && thread.deletingAt === undefined && (thread.tags ?? []).every((tag) => !CHILD_RUN_TAGS.has(tag)) ? thread : null;
};

/** Whether a run in this thread is offered the tool. */
export const issueLinkAllowed = internalQuery
    .input({ threadId: v.string().max(MAX_LENGTH.id), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.boolean())
    .query(async ({ args, ctx }) => (await issueThread(ctx, args.threadId, args.userId)) !== null);

/** Links one issue to the run's chat. `threadId` and `userId` come from the run, only `url` from the model. */
export const linkIssue = internalMutation
    .input({ threadId: v.string().max(MAX_LENGTH.id), url: v.string().max(MAX_LENGTH.url), userId: v.string().max(MAX_LENGTH.id) })
    .output(
        v.object({
            reference: v.optional(v.string()),
            status: v.union(
                v.literal("added"),
                v.literal("already_linked"),
                v.literal("full"),
                v.literal("not_allowed"),
                v.literal("not_an_issue"),
                v.literal("unsupported_host"),
            ),
        }),
    )
    .mutation(async ({ args: { threadId, url, userId }, ctx }) => {
        const thread = await issueThread(ctx, threadId, userId);

        if (!thread) {
            return { status: "not_allowed" as const };
        }

        const read = readAgentIssueLink(url);

        if ("refusal" in read) {
            return { status: read.refusal };
        }

        const { issue } = read;

        // A model comparison's column links the chat that holds it, which has to pass the same rule.
        const target = await linkedThreadOf(ctx, userId, thread._id);

        if (target !== thread._id && !(await issueThread(ctx, target, userId))) {
            return { status: "not_allowed" as const };
        }

        const { added, existing } = await addIssueLinks(ctx, { createdBy: "agent", issues: [issue], threadId: target, userId });
        const reference = issueReferenceOf(issue);

        if (added.length > 0) {
            return { reference, status: "added" as const };
        }

        return { reference, status: existing.has(issue.url) ? ("already_linked" as const) : ("full" as const) };
    });
