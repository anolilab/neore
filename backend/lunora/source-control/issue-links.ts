/**
 * The write surface for a thread's issue links (`threadIssueLinks` belongs to `source-control`): the message write links
 * the issues the owner pasted, an agent's tool links the one it works on (`issue-agent.ts`), and the thread's hard delete
 * removes them. Plain functions over `ctx.db`, so they run in the caller's transaction. A soft delete leaves them alone:
 * search asks the thread itself.
 */
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { promptCannotNameChat } from "../chat/lib/attached-text";
import { withoutFencedCode } from "../lib/code-fence";
import { logger } from "../lib/logger";
import type { IssueLink } from "./issue-reference";
import { issueLinksInText } from "./issue-reference";

const MAX_ISSUE_LINKS_PER_MESSAGE = 5;
/** Also how every read of one thread's links is bounded. */
const MAX_ISSUE_LINKS_PER_THREAD = 20;

export const issueLinksOfThread = async (ctx: Pick<QueryCtx, "db">, userId: string, threadId: Id<"threads">): Promise<Doc<"threadIssueLinks">[]> =>
    await ctx.db
        .query("threadIssueLinks")
        .withIndex("by_user_and_threadId", (q) => q.eq("userId", userId).eq("threadId", threadId))
        .take(MAX_ISSUE_LINKS_PER_THREAD);

interface SavedPrompt {
    /** What an edited message said before: a link it already held is not pasted now, whoever wrote it, and may have been removed since. */
    editedFrom?: string;
    message: Parameters<typeof promptCannotNameChat>[0];
    /** The thread as the message write read it. */
    thread: Pick<Doc<"threads">, "_id" | "deleted" | "isTemporary" | "runner" | "userId">;
    /** The row's `typedText`: no attachment, quote, guest note or app text. */
    typedText: string | undefined;
    /** Who sent the message. */
    userId: string | undefined;
}

/** The chat an issue link belongs to: a model comparison sends one prompt to a chat per model, so its parent stands for all. */
export const linkedThreadOf = async (ctx: Pick<QueryCtx, "db">, userId: string, threadId: Id<"threads">): Promise<Id<"threads">> => {
    const relationship = await ctx.db
        .query("threadRelationships")
        .withIndex("by_thread", (q) => q.eq("threadId", threadId))
        .first();

    if (relationship?.branchType !== "comparison") {
        return threadId;
    }

    const parent = await ctx.db.get("threads", relationship.parentThreadId);

    return parent?.userId === userId && !parent.deleted && !parent.isTemporary ? parent._id : threadId;
};

/**
 * The one insert of issue links: each address once, and no more than a thread holds. A link already there is left as it was,
 * its maker included. `threadId` is what {@link linkedThreadOf} answers.
 */
export const addIssueLinks = async (
    ctx: Pick<MutationCtx, "db" | "now">,
    {
        createdBy,
        issues,
        startedWork,
        threadId,
        userId,
    }: {
        createdBy: Doc<"threadIssueLinks">["createdBy"];
        issues: ReadonlyArray<IssueLink>;
        /** The chat was opened to work on the issue. */
        startedWork?: true;
        threadId: Id<"threads">;
        userId: string;
    },
): Promise<{ added: IssueLink[]; existing: ReadonlySet<string> }> => {
    const links = await issueLinksOfThread(ctx, userId, threadId);
    const existing = new Set(links.map((link) => link.url));
    const added = issues.filter((issue) => !existing.has(issue.url)).slice(0, MAX_ISSUE_LINKS_PER_THREAD - existing.size);

    for (const issue of added) {
        await ctx.db.insert("threadIssueLinks", { ...issue, createdAt: ctx.now, createdBy, ...(startedWork && { startedWork }), threadId, userId });
    }

    return { added, existing };
};

/**
 * Links the issues the owner pasted into a message of their own thread. Only text they typed counts: a row an outside agent
 * or the app wrote part of, or one with a not-typed mark, links nothing. In a chat on a computer a prompt nobody said they typed (an older
 * app's) still links, which only its owner sees. An address in a fenced code block links nothing: that is where the app's prompts put what
 * the host sent, a stranger's comment among it. Reads nothing unless the text holds an issue link,
 * and never fails the message it runs beside.
 */
export const linkTypedIssues = async (
    ctx: Pick<MutationCtx, "db" | "now">,
    { editedFrom = "", message, thread, typedText, userId }: SavedPrompt,
): Promise<void> => {
    if (typedText === undefined || userId === undefined || thread.userId !== userId || thread.isTemporary || thread.deleted) {
        return;
    }

    if (promptCannotNameChat(message, { onComputer: thread.runner === "host" })) {
        return;
    }

    try {
        const before = new Set(issueLinksInText(withoutFencedCode(editedFrom), Infinity).map((issue) => issue.url));
        const issues = issueLinksInText(withoutFencedCode(typedText), MAX_ISSUE_LINKS_PER_MESSAGE + before.size)
            .filter((issue) => !before.has(issue.url))
            .slice(0, MAX_ISSUE_LINKS_PER_MESSAGE);

        if (issues.length === 0) {
            return;
        }

        await addIssueLinks(ctx, { createdBy: "owner", issues, threadId: await linkedThreadOf(ctx, userId, thread._id), userId });
    } catch (error) {
        logger.warn("issue links not saved:", error);
    }
};

/** Removes every issue link of a thread, whatever their number: called from the thread's hard delete. */
export const deleteIssueLinksOfThread = async (ctx: Pick<MutationCtx, "db">, userId: string | undefined, threadId: Id<"threads">): Promise<void> => {
    if (userId === undefined) {
        return;
    }

    // Two accounts merged into one can leave a thread with more links than a paste adds.
    for (;;) {
        const links = await issueLinksOfThread(ctx, userId, threadId);

        for (const link of links) {
            await ctx.db.delete("threadIssueLinks", link._id);
        }

        if (links.length < MAX_ISSUE_LINKS_PER_THREAD) {
            return;
        }
    }
};
