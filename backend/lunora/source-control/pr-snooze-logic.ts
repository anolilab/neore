/**
 * What one host read means for a chat that is snoozed until its pull request changes. Pure, so every rule is pinned by a table: the
 * caller reads the host (`pr-snooze-poll.ts`), passes the observation and what the chat's snooze has seen, and does what the decision says.
 *
 * The first look is the baseline: what is already so is recorded, not reported. A change that landed between the snooze and that look
 * (a failed read, a phone that was offline) is told by the host's own times, compared with the moment of the snooze.
 * A label, a check that merely starts, a move of the base branch and whatever the person does themselves end nothing.
 */
import type { SnoozeWakeReason } from "../chat/lib/snooze-wake";
import type { PullRequestObservation } from "./pr-watch-logic";
import { isByWatcher } from "./pr-watch-logic";

/** `failing`: a check that counts has failed while others still run. */
export type SnoozeChecks = "failed" | "failing" | "none" | "passed" | "running";

/** What a snooze has seen of one pull request. Everything but `since` is absent until the first look. */
export interface PullRequestSnoozeState {
    /** Who approves or asks for changes (`approvalsOf`). */
    approvals?: string;
    checks?: SnoozeChecks;
    /** Absent while the host has not said whether it merges. */
    conflicting?: boolean;
    headSha?: string;
    /** When the newest review by someone else was submitted, by the host's clock; 0 when there is none. */
    reviewAt?: number;
    /** When the person chose the snooze: only what came after it counts. */
    since: number;
}

export type SnoozeDecision =
    /** Nothing that counts: the chat stays snoozed. */
    | { action: "keep"; state: PullRequestSnoozeState }
    /** The pull request had ended before the chat was snoozed: it cannot change any more, and nothing about it is news. */
    | { action: "over"; reason: "closed" | "merged" }
    | { action: "wake"; reason: SnoozeWakeReason };

/**
 * How long after the snooze the host's "last changed" time must be before a first look takes it for a change it cannot name (a push, whose
 * time no host gives). A first look right after the snooze thus never reports what the person did just before it, whatever the clocks say.
 */
export const FIRST_LOOK_GRACE_MS = 5000;

/** Host times are whole seconds, so what came in the second of the snooze counts as after it. */
const wholeSecond = (ms: number): number => Math.floor(ms / 1000) * 1000;

export const snoozeChecksOf = ({ checks, checksSettled }: Pick<PullRequestObservation, "checks" | "checksSettled">): SnoozeChecks => {
    if (checks === "pending") {
        return "running";
    }

    if (checks === "failing") {
        return checksSettled === true ? "failed" : "failing";
    }

    // Passing with nothing that settled: no check ran, or only checks nobody waits for are on their way.
    return checksSettled === true ? "passed" : "none";
};

/** Whether checks finished between two looks. `failed` to `failing` is a run that starts again. */
const haveFinished = (before: SnoozeChecks, now: SnoozeChecks): boolean =>
    before !== now && (now === "failed" || now === "passed" || (now === "failing" && before !== "failed"));

export const decideSnooze = (previous: PullRequestSnoozeState, observed: PullRequestObservation): SnoozeDecision => {
    const since = wholeSecond(previous.since);
    const isFirstLook = previous.headSha === undefined;

    if (observed.state !== "open") {
        const wasOver = isFirstLook && observed.endedAt !== undefined && observed.endedAt < since;

        return { action: wasOver ? "over" : "wake", reason: observed.state };
    }

    const login = observed.watcherLogin.trim();
    const checks = snoozeChecksOf(observed);
    const finished = previous.checks === undefined ? (observed.checksFinishedAt ?? 0) >= since : haveFinished(previous.checks, checks);
    const reviewAt = Math.max(0, ...observed.reviews.filter((review) => !isByWatcher(review, login)).map((review) => review.submittedAt ?? 0));
    // Without the login the person's own verdict is in the list, so it says nothing about anybody else's.
    const approvals = login === "" ? undefined : observed.approvals;
    const isReviewed =
        reviewAt > (previous.reviewAt ?? since - 1) || (approvals !== undefined && previous.approvals !== undefined && approvals !== previous.approvals);

    // The first that holds is the one told: what stops the merge, then what people said, then what went well.
    const changes: ReadonlyArray<readonly [SnoozeWakeReason, boolean]> = [
        ["commit", !isFirstLook && observed.headSha !== previous.headSha],
        ["conflict", previous.conflicting === false && observed.mergeable === "conflicting"],
        ["checks_failed", finished && (checks === "failed" || checks === "failing")],
        ["review", isReviewed],
        ["comment", (observed.noteAt ?? 0) >= since],
        ["checks_passed", finished && checks === "passed"],
        ["updated", isFirstLook && (observed.updatedAt ?? 0) > previous.since + FIRST_LOOK_GRACE_MS],
    ];
    const change = changes.find(([, holds]) => holds);

    if (change !== undefined) {
        return { action: "wake", reason: change[0] };
    }

    const seenApprovals = approvals ?? previous.approvals;
    const conflicting = observed.mergeable === "unknown" ? previous.conflicting : observed.mergeable === "conflicting";

    return {
        action: "keep",
        state: {
            ...(seenApprovals !== undefined && { approvals: seenApprovals }),
            checks,
            ...(conflicting !== undefined && { conflicting }),
            headSha: observed.headSha,
            reviewAt,
            since: previous.since,
        },
    };
};
