import type { ReviewThread, ThreadComment } from "@neore/backend/source-control/types";

/** What this screen did to a conversation, and when the host answered that it took it. */
export type ThreadChange = { at: number; threadId: string } & ({ isResolved: boolean } | { reply: ThreadComment });

/**
 * What was done here and a read may not show yet. Only a read that STARTED after the host's answer is sure to: one that was already out
 * lands later and still has the state from before.
 */
export const notYetRead = <Change extends { at: number }>(changes: ReadonlyArray<Change>, readAt: number | undefined): Change[] =>
    changes.filter((change) => readAt === undefined || readAt <= change.at);

/** The conversations as the host has them now, without reading the list again and losing the pages and the place the person is at. */
export const withChanges = (threads: ReadonlyArray<ReviewThread>, changes: ReadonlyArray<ThreadChange>): ReviewThread[] =>
    threads.map((thread) => {
        const own = changes.filter((change) => change.threadId === thread.id);
        const known = new Set(thread.comments.map((comment) => comment.id));
        const added = own
            .filter((change) => "reply" in change)
            .map((change) => change.reply)
            .filter((reply) => !known.has(reply.id));
        const toggled = own.findLast((change) => "isResolved" in change);

        return {
            ...thread,
            ...toggled !== undefined && { canResolve: true, canUnresolve: true, isResolved: toggled.isResolved },
            ...thread.commentCount !== undefined && { commentCount: thread.commentCount + added.length },
            comments: [...thread.comments, ...added],
        };
    });
