import type { ReviewThread, ThreadComment } from "@neore/backend/source-control/types";

/** What this screen did to the conversations since they were read. The host has taken it; the next read shows it itself. */
export interface ThreadChanges {
    replies: Readonly<Record<string, ReadonlyArray<ThreadComment>>>;
    resolved: Readonly<Record<string, boolean>>;
}

export const NO_CHANGES: ThreadChanges = { replies: {}, resolved: {} };

/** The conversations as the host has them now, without reading the list again and losing the pages and the place the person is at. */
export const withChanges = (threads: ReadonlyArray<ReviewThread>, { replies, resolved }: ThreadChanges): ReviewThread[] =>
    threads.map((thread) => {
        const isResolved = resolved[thread.id];
        const known = new Set(thread.comments.map((comment) => comment.id));
        const added = (replies[thread.id] ?? []).filter((reply) => !known.has(reply.id));

        return {
            ...thread,
            ...isResolved !== undefined && { canResolve: true, canUnresolve: true, isResolved },
            ...thread.commentCount !== undefined && { commentCount: thread.commentCount + added.length },
            comments: [...thread.comments, ...added],
        };
    });
