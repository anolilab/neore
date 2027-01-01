import type { MergeState } from "@neore/backend/source-control/types";

/**
 * Where one row of the turn card stands. `unread` is an answer that could not be had (a refused read, a partial list): it is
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

/** What the reviews say: verdicts only. The threads and comments left open are the findings row's. */
export const reviewsStanding = ({
    answer,
    loading,
}: Read<{ approvals: number; changesRequested: number; complete: boolean; earlierApprovals: number; undatedApprovals: number }>): Standing => {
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
