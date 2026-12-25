import type { MergeState } from "@neore/backend/source-control/types";

/**
 * Where one row of the readiness card stands. `unread` is an answer that could not be had (a refused read, a partial list): it is
 * never shown as ready. `note` says something without holding the merge (no review yet, no checks on this commit).
 */
export type Standing = "attention" | "blocked" | "loading" | "note" | "ready" | "unread" | "waiting";

interface Read<T> {
    /** `undefined` once the read failed or was refused. */
    answer: T | undefined;
    loading: boolean;
}

export const checksStanding = ({ answer, loading }: Read<{ rollup: { complete: boolean; state: "failing" | "none" | "passing" | "pending" } }>): Standing => {
    if (loading) {
        return "loading";
    }

    if (answer === undefined) {
        return "unread";
    }

    const { complete, state } = answer.rollup;

    if (state === "failing") {
        return "blocked";
    }

    if (state === "pending") {
        return "waiting";
    }

    if (!complete) {
        return "unread";
    }

    return state === "none" ? "note" : "ready";
};

interface UnresolvedThreads {
    /** `false` when more threads are left to read: the count is then the least there are. */
    complete: boolean;
    count: number;
}

/** The unresolved threads among the pages already read; `undefined` when none was. */
export const unresolvedOf = (
    pages: ReadonlyArray<{ hasMore?: boolean; status: string; threads?: ReadonlyArray<{ isResolved: boolean }> }> | undefined,
): UnresolvedThreads | undefined => {
    const read = pages?.filter((page) => page.status === "ok") ?? [];

    if (pages === undefined || read.length === 0) {
        return undefined;
    }

    return {
        complete: read.length === pages.length && read.at(-1)?.hasMore !== true,
        count: read.flatMap((page) => page.threads ?? []).filter((thread) => !thread.isResolved).length,
    };
};

/** Two reads of threads as one; `undefined` when either could not be had. */
export const bothUnresolved = (left: UnresolvedThreads | undefined, right: UnresolvedThreads | undefined): UnresolvedThreads | undefined =>
    left && right && { complete: left.complete && right.complete, count: left.count + right.count };

export const reviewsStanding = (
    { answer, loading }: Read<{ approvals: number; changesRequested: number; complete: boolean; earlierApprovals: number; undatedApprovals: number }>,
    threads: Read<UnresolvedThreads>,
): Standing => {
    if (loading) {
        return "loading";
    }

    if (answer === undefined) {
        return "unread";
    }

    if (answer.changesRequested > 0) {
        return "blocked";
    }

    if (!answer.complete) {
        return "unread";
    }

    if (threads.loading) {
        return "loading";
    }

    if (threads.answer === undefined) {
        return "unread";
    }

    if (threads.answer.count > 0) {
        return "attention";
    }

    if (!threads.answer.complete) {
        return "unread";
    }

    if (answer.approvals > 0) {
        return "ready";
    }

    // Nobody is known to have approved what is on screen, only what it was before a push or a commit the host does not name.
    return answer.earlierApprovals + answer.undatedApprovals > 0 ? "attention" : "note";
};

/** `behindBy` is `undefined` when the host's comparison with the base branch could not be read. */
export const baseStanding = ({ answer, loading }: Read<MergeState>, comparison: Read<number>): Standing => {
    if (loading) {
        return "loading";
    }

    if (answer === "conflicting") {
        return "blocked";
    }

    if (answer === undefined || ["draft", "unknown"].includes(answer)) {
        return "unread";
    }

    if (answer === "behind") {
        return "waiting";
    }

    if (comparison.loading) {
        return "loading";
    }

    if (comparison.answer === undefined) {
        return "unread";
    }

    return comparison.answer > 0 ? "attention" : "ready";
};

/** The one that decides the card's headline first: what holds the merge, then what is unknown, then what is worth a look. */
const ORDER: ReadonlyArray<Standing> = ["blocked", "waiting", "loading", "unread", "attention"];

/** What the card says over all its rows: ready only when every row was read and none asks for anything. */
export const overallStanding = (rows: ReadonlyArray<Standing>, host: { draft: boolean; state: MergeState | undefined }): Exclude<Standing, "note"> => {
    const found = ORDER.find((standing) => rows.includes(standing)) as Exclude<Standing, "note"> | undefined;

    // The host's own rules hold it back (a missing approval, a draft), whatever the rows found.
    if (found !== "blocked" && (host.draft || host.state === "blocked")) {
        return "waiting";
    }

    return found ?? "ready";
};
