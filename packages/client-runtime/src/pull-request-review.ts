/** Placing a review's comments on a diff, and what its draft stands for. Shared by the web and the phone. */
import type { DiffSide } from "./pull-request-diff";

/** The verdicts a person may give, each behind the capability that offers it: one the host lacks is not shown. */
export const VERDICT_CAPABILITIES = {
    approve: "review.verdictApprove",
    comment: "review.verdictComment",
    request_changes: "review.verdictRequestChanges",
} as const;

/** Where a comment sits in its file's diff; `line` is `null` once it points at no line of it. */
export interface LinePlace {
    line: number | null;
    side: DiffSide;
}

export const lineKey = (side: DiffSide, line: number): string => `${side}:${line}`;

/** Where a thread sits in its file's diff; `null` for one that no longer points at a line of it. */
export const threadLineKey = (thread: LinePlace): string | null => (thread.line === null ? null : lineKey(thread.side, thread.line));

/** `items` by the line they belong to; an item with no line is left out. */
export const groupByLine = <T>(items: ReadonlyArray<T>, keyOf: (item: T) => string | null): Map<string, T[]> => {
    const groups = new Map<string, T[]>();

    for (const item of items) {
        const key = keyOf(item);

        if (key !== null) {
            groups.set(key, [...(groups.get(key) ?? []), item]);
        }
    }

    return groups;
};

/** The threads of a file that sit on no line of the diff shown: outdated by a newer commit, or on a line the patch cut off. */
export const unplacedThreads = <Thread extends LinePlace>(threads: ReadonlyArray<Thread>, placed: ReadonlySet<string>): Thread[] =>
    threads.filter((thread) => {
        const key = threadLineKey(thread);

        return key === null || !placed.has(key);
    });

/**
 * An approval given on an earlier commit does not follow a push: a draft with no comments would otherwise be posted with it on the new
 * head. It reads as not chosen until the reviewer approves again. A draft with comments stays on the commit they were written against.
 */
export const isApprovalFromEarlier = (
    draft: { comments: ReadonlyArray<unknown>; commitId: string; verdict: string | null } | null | undefined,
    headSha: string,
): boolean => draft?.verdict === "approve" && draft.comments.length === 0 && draft.commitId !== headSha;

/** How many of the files are marked as viewed; one that changed since is not. */
export const countViewed = (paths: Iterable<string>, states: ReadonlyMap<string, string>): number => {
    let count = 0;

    for (const path of paths) {
        count += states.get(path) === "viewed" ? 1 : 0;
    }

    return count;
};
