/**
 * The decisions of a pull request watch: what one host read means for a thread that asked to be woken. Pure, so every
 * rule is pinned by a table. No clock, database or host in here: the caller reads the host, passes the observation and
 * the stored watch state, and writes back whatever the decision says.
 *
 * A watch is silent at its first read (its baseline): whatever is already failing, passing, conflicting or reviewed when it
 * starts is recorded, not reported. After that, each occurrence wakes the thread once: a failing head, a head whose checks
 * pass, the remaining checks of a failing head finishing, the base branch moving (once per head), a conflict on a head, a
 * rebase the host asks for before it merges (once per head), a newer review by someone other than the watcher, a comment
 * someone else wrote or edited, a change of who approves or asks for changes, or a merge (which ends the watch once it was
 * delivered). An occurrence seen during a cooldown is kept as pending and
 * delivered once the cooldown has passed. A watch that has reached its wake cap ends on its next read, and the caller
 * stops it.
 */

export const PR_WATCH_MAX_WAKES = 5;
export const PR_WATCH_WAKE_COOLDOWN_MS = 10 * 60 * 1000;

export type WatchWakeReason = "approval" | "base" | "checks" | "conflict" | "merged" | "note" | "passed" | "rebase" | "review" | "settled";

/** What each reason says in English: the wake prompt's words and the push text of a watch notice. The web words the same keys in each language. */
export const REASON_TEXT: Record<WatchWakeReason, string> = {
    approval: "who approves it or asks for changes is different now",
    base: "its base branch moved",
    checks: "checks are failing on its latest commit",
    conflict: "it now conflicts with its base branch",
    merged: "it was merged",
    note: "someone else wrote or edited a comment on it",
    passed: "its checks passed on its latest commit",
    rebase: "it has to be rebased on its base branch before it can merge",
    review: "someone else reviewed it",
    settled: "the rest of its checks finished after the failure",
};

/** The reasons a watch notice names: its body is the reason keys, comma-separated. Anything else in it is dropped. */
export const watchReasonsOf = (body: string | undefined): WatchWakeReason[] =>
    (body ?? "").split(",").filter((reason): reason is WatchWakeReason => Object.hasOwn(REASON_TEXT, reason));

/** What the watch keeps between reads. Every key is optional: an absent key means nothing was seen yet. */
export interface PullRequestWatchState {
    /** Who approves or asks for changes, as last seen (`approvalsOf`). */
    approvals?: string;
    /** The head whose base move was already reported (or kept pending): one report per head. */
    baseHeadSha?: string;
    /** The base branch and its tip as first read for the current head. */
    baseKey?: string;
    /** Set once the watch has taken its baseline read. */
    baselined?: boolean;
    /** The head whose failing checks were already seen (and reported, or kept pending). */
    checksHeadSha?: string;
    /** The head whose conflict was already seen (and reported, or kept pending). */
    conflictHeadSha?: string;
    /**
     * Set once the passing, settled, base and approval keys have their baseline. A watch started before they existed records
     * them silently on its next read instead of waking for what was already so.
     */
    extended?: boolean;
    /** The newest head read; absent until the baseline read. */
    headSha?: string;
    /** When the last wake was sent. Absent: none sent in this watch yet. */
    lastWakeAt?: number;
    /** Set once a merge was seen: the watch ends when its wake is delivered. */
    merged?: boolean;
    /** When the newest comment seen was last written or edited, by the host's clock. Absent: comments have no baseline yet. */
    noteAt?: number;
    /** The head whose passing checks were already seen. */
    passedHeadSha?: string;
    /** Occurrences seen during a cooldown, delivered once it has passed. */
    pending?: WatchWakeReason[];
    /** The head whose need of a rebase was already seen; empty when the first read asked for none. Absent: no baseline yet. */
    rebaseHeadSha?: string;
    /** The newest review by someone other than the watcher that the watch has seen, by id. */
    reviewId?: string;
    /** The head whose checks were already seen all finished after a failure (or finished when the failure was seen). */
    settledHeadSha?: string;
    /** Wakes sent so far, across restarts of the watch: a restart does not reset the cap. */
    wakes?: number;
}

export interface PullRequestObservation {
    /** Who approves or asks for changes now (`approvalsOf`); absent when not every review could be listed. */
    approvals?: string;
    /** The base branch and its tip now (`branch@sha`); absent when it was not read. */
    baseKey?: string;
    /** Whether every required check has finished (`pending` while any is still running). */
    checks: "failing" | "passing" | "pending";
    /** When the newest of the finished checks finished, on a host that says so. */
    checksFinishedAt?: number;
    /** Whether any check ran and none is still running or unlisted. */
    checksSettled?: boolean;
    /** On a pull request that is no longer open: when it was merged, or last changed when the host names no merge time. */
    endedAt?: number;
    /** Names of the failing checks, for the wake's summary. Only text the host sent: untrusted. */
    failingCheckNames: ReadonlyArray<string>;
    /** The head commit now. */
    headSha: string;
    /** Whether the host can merge the head. `unknown` while the host has not computed it. */
    mergeable: "clean" | "conflicting" | "unknown";
    /**
     * When the newest comment by another person was last written or edited; for a watch without {@link PullRequestWatchState.noteAt},
     * when this read began. Absent when the comments could not be read.
     */
    noteAt?: number;
    /** Whether the host merges the head only after a rebase on its base branch. Absent while the host has not worked that out. */
    rebaseNeeded?: boolean;
    /** Every submitted review, newest first, as the host lists them now. */
    reviews: ReadonlyArray<{ authorLogin: string; id: string; submittedAt?: number }>;
    /**
     * Set only when the host holds more reviews than were listed and the list does not reach the seen review: what a direct read of
     * the seen review found. `present`: it exists beyond the read, so every listed review is newer. `gone`: it was deleted. `unknown`:
     * the read failed, so nothing can be said and the marker stays where it is.
     */
    seenReviewBeyondRead?: "gone" | "present" | "unknown";
    /** When the seen review was submitted (epoch ms), with `present`: the listed reviews are ordered against it. */
    seenReviewSubmittedAt?: number;
    /** The host's state of the pull request now. */
    state: "closed" | "merged" | "open";
    /** When the host last changed anything on the pull request, a label or a comment included. */
    updatedAt?: number;
    /** The person's own login. Their reviews never wake them. */
    watcherLogin: string;
}

export type WatchDecision =
    /** Nothing to do: the watch keeps its state (possibly updated with what was seen). */
    | { action: "none"; state: PullRequestWatchState }
    /** The baseline read: recorded silently, nothing reported. */
    | { action: "baseline"; state: PullRequestWatchState }
    /** The thread is woken once, for every reason owed, and the watch goes on. */
    | { action: "wake"; reasons: WatchWakeReason[]; state: PullRequestWatchState }
    /** The watch is over: the pull request is no longer open, or the wake cap was reached. The caller stops it. */
    | { action: "end"; reason: "closed" | "cap"; state: PullRequestWatchState };

/**
 * Whether the review is the watcher's own. Host logins are not case-sensitive, so the comparison is not either. With no
 * watcher login (the lookup failed) no review is known to be the watcher's, so every one counts as someone else's.
 */
export const isByWatcher = (review: { authorLogin: string }, watcherLogin: string): boolean =>
    watcherLogin !== "" && review.authorLogin.toLowerCase() === watcherLogin.toLowerCase();

/**
 * The reviews by someone other than the watcher. With a missing login all of them: a review of the watcher's own may then wake
 * the watch, which is accepted, because a real review that goes unnoticed is worse than a spurious wake.
 */
const reviewsByOthers = (observed: PullRequestObservation): { authorLogin: string; id: string; submittedAt?: number }[] =>
    observed.reviews.filter((review) => !isByWatcher(review, observed.watcherLogin.trim()));

/**
 * Who approves and who asks for changes: each other reviewer's newest verdict, by login. A comment changes no verdict and a
 * dismissed review takes its verdict away, so this moves only when the approval state does. `reviews` is newest first.
 */
export const approvalsOf = (reviews: ReadonlyArray<{ authorLogin: string; state: string }>, watcherLogin: string): string => {
    const verdicts = new Map<string, string>();

    for (const review of reviews) {
        const login = review.authorLogin.toLowerCase();

        if (!verdicts.has(login) && ["approved", "changes_requested", "dismissed"].includes(review.state) && !isByWatcher(review, watcherLogin)) {
            verdicts.set(login, review.state);
        }
    }

    return [...verdicts]
        .filter(([, state]) => state !== "dismissed")
        .map(([login, state]) => `${login}:${state}`)
        .toSorted((a, b) => a.localeCompare(b))
        .join(",");
};

/** The review a read leaves as the watch's marker: the newest by someone other than the watcher. */
const newestReviewByOthers = (observed: PullRequestObservation): { authorLogin: string; id: string } | undefined => reviewsByOthers(observed)[0];

/**
 * The reviews by others that are newer than the one the watch last saw. The host lists reviews newest first, so those are
 * the entries before the seen one. With no seen review, every review by others is new. `left` is true when a seen review
 * is no longer listed at all: nothing can be said about what is new, so the caller re-baselines instead.
 */
const newerReviewsByOthers = (
    observed: PullRequestObservation,
    seenId: string | undefined,
): { left: boolean; newer: { authorLogin: string; id: string; submittedAt?: number }[] } => {
    if (seenId === undefined) {
        return { left: false, newer: reviewsByOthers(observed) };
    }

    const at = observed.reviews.findIndex((review) => review.id === seenId);

    if (at === -1) {
        return { left: true, newer: [] };
    }

    // The list is sorted by submission time, so a review above the seen one was submitted at or after it. Host times have one-second
    // resolution, so an EQUAL time counts as newer (a spurious wake is accepted over a missed review); only a time before the seen
    // one's, which a sorted list does not show, rules a review out. This differs on purpose from the beyond-read path, which has no
    // such order against the marker and compares strictly.
    const seenAt = observed.reviews[at]?.submittedAt ?? 0;

    return {
        left: false,
        newer: observed.reviews
            .slice(0, at)
            .filter(
                (review) =>
                    !isByWatcher(review, observed.watcherLogin.trim()) && (seenAt === 0 || review.submittedAt === undefined || review.submittedAt >= seenAt),
            ),
    };
};

/** The keys a first read records for the triggers added after checks, conflicts and reviews. */
const extendedBaseline = (observed: PullRequestObservation): PullRequestWatchState => {
    return {
        extended: true,
        ...(observed.approvals !== undefined && { approvals: observed.approvals }),
        ...(observed.baseKey !== undefined && { baseKey: observed.baseKey }),
        ...(observed.checks === "passing" && observed.checksSettled === true && { passedHeadSha: observed.headSha }),
        ...(observed.checks !== "pending" && observed.checksSettled === true && { settledHeadSha: observed.headSha }),
    };
};

/** Passing checks, the rest of a failing head's checks, the base branch and the approvals, against what was seen. */
const noteExtended = (
    previous: PullRequestWatchState,
    observed: PullRequestObservation,
    next: PullRequestWatchState,
    owe: (reason: WatchWakeReason) => void,
): void => {
    const { headSha } = observed;

    if (observed.checks === "passing" && observed.checksSettled === true && previous.passedHeadSha !== headSha) {
        next.passedHeadSha = headSha;
        next.settledHeadSha = headSha;
        owe("passed");
    } else if (observed.checks === "failing" && observed.checksSettled === true && previous.settledHeadSha !== headSha) {
        next.settledHeadSha = headSha;

        // Only when an earlier read already saw this head fail while checks still ran: otherwise the failure's own wake says it all.
        if (previous.checksHeadSha === headSha) {
            owe("settled");
        }
    }

    if (previous.headSha !== headSha) {
        // A push most likely took the newer base in: its tip is recorded again, silently.
        delete next.baseKey;

        if (observed.baseKey !== undefined) {
            next.baseKey = observed.baseKey;
        }
    } else if (observed.baseKey !== undefined && previous.baseHeadSha !== headSha) {
        if (previous.baseKey === undefined) {
            next.baseKey = observed.baseKey;
        } else if (previous.baseKey !== observed.baseKey) {
            next.baseKey = observed.baseKey;
            next.baseHeadSha = headSha;
            owe("base");
        }
    }

    if (observed.approvals !== undefined) {
        next.approvals = observed.approvals;

        if (previous.approvals !== undefined && previous.approvals !== observed.approvals) {
            owe("approval");
        }
    }
};

/** The baseline of the rebase and comment triggers, also for a watch that ran before they existed. */
const followedBaseline = (previous: PullRequestWatchState, observed: PullRequestObservation): PullRequestWatchState => {
    return {
        ...(previous.noteAt === undefined && observed.noteAt !== undefined && { noteAt: observed.noteAt }),
        ...(previous.rebaseHeadSha === undefined && observed.rebaseNeeded !== undefined && { rebaseHeadSha: observed.rebaseNeeded ? observed.headSha : "" }),
    };
};

/** A rebase the host asks for, and a comment written or edited, against what was seen. */
const noteFollowed = (
    previous: PullRequestWatchState,
    observed: PullRequestObservation,
    next: PullRequestWatchState,
    owe: (reason: WatchWakeReason) => void,
): void => {
    Object.assign(next, followedBaseline(previous, observed));

    if (observed.rebaseNeeded === true && previous.rebaseHeadSha !== undefined && previous.rebaseHeadSha !== observed.headSha) {
        next.rebaseHeadSha = observed.headSha;
        owe("rebase");
    }

    if (observed.noteAt !== undefined && previous.noteAt !== undefined && observed.noteAt > previous.noteAt) {
        next.noteAt = observed.noteAt;
        owe("note");
    }
};

/**
 * A pull request that is no longer open. Closing ends the watch silently. A merge seen by a running watch wakes the thread
 * once: the watch stays until that wake was delivered (its reason left `pending`), then ends.
 */
const decideEnded = (previous: PullRequestWatchState, observed: PullRequestObservation, now: number): WatchDecision => {
    const owedMerge = (previous.merged === true ? previous.pending?.includes("merged") : previous.baselined) === true;

    if (observed.state !== "merged" || !owedMerge || (previous.wakes ?? 0) >= PR_WATCH_MAX_WAKES) {
        return { action: "end", reason: "closed", state: previous };
    }

    // Only the merge is left to say: whatever else was pending is about a pull request that no longer changes.
    return deliver(previous, { ...previous, merged: true }, ["merged"], now);
};

/**
 * One host read against a watch. The result's `state` is what the caller stores. An occurrence due during a cooldown is
 * recorded as pending (with the markers it set), so it is still delivered after the cooldown even if the head has moved on.
 */
export const decideWatch = (previous: PullRequestWatchState, observed: PullRequestObservation, now: number): WatchDecision => {
    if (observed.state !== "open") {
        return decideEnded(previous, observed, now);
    }

    const review = newestReviewByOthers(observed);

    if (previous.baselined !== true) {
        // A restart keeps the count: only the baseline's keys are new.
        return {
            action: "baseline",
            state: {
                baselined: true,
                headSha: observed.headSha,
                ...(observed.checks === "failing" && { checksHeadSha: observed.headSha }),
                ...(observed.mergeable === "conflicting" && { conflictHeadSha: observed.headSha }),
                ...(review !== undefined && { reviewId: review.id }),
                ...extendedBaseline(observed),
                ...followedBaseline({}, observed),
                ...(previous.wakes !== undefined && { wakes: previous.wakes }),
            },
        };
    }

    // A capped watch ends on its next read, whatever the read shows: it must not keep occupying a slot.
    if ((previous.wakes ?? 0) >= PR_WATCH_MAX_WAKES) {
        return { action: "end", reason: "cap", state: previous };
    }

    // A pass, a finish or a rebase still waiting out a cooldown says nothing about a newer head, so a push drops it.
    const owed: WatchWakeReason[] = (previous.pending ?? []).filter(
        (reason) => previous.headSha === observed.headSha || (reason !== "passed" && reason !== "rebase" && reason !== "settled"),
    );
    const next: PullRequestWatchState = { ...previous, headSha: observed.headSha };
    const owe = (reason: WatchWakeReason): void => {
        if (!owed.includes(reason)) {
            owed.push(reason);
        }
    };

    if (previous.extended === true) {
        noteExtended(previous, observed, next, owe);
    } else {
        Object.assign(next, extendedBaseline(observed));
    }

    noteFollowed(previous, observed, next, owe);

    if (observed.checks === "failing" && previous.checksHeadSha !== observed.headSha) {
        next.checksHeadSha = observed.headSha;

        if (!owed.includes("checks")) {
            owed.push("checks");
        }
    }

    if (observed.mergeable === "conflicting" && previous.conflictHeadSha !== observed.headSha) {
        next.conflictHeadSha = observed.headSha;

        if (!owed.includes("conflict")) {
            owed.push("conflict");
        }
    }

    const { left, newer } = newerReviewsByOthers(observed, previous.reviewId);

    if (left && observed.seenReviewBeyondRead === "unknown") {
        // The seen review could not be looked up: it neither wakes nor moves, so the next read decides with it still in place.
    } else if (left && observed.seenReviewBeyondRead === "present") {
        // The seen review exists beyond the read, and the list is in host order, not submission order, so submission time decides: a
        // review by someone else submitted at or after the seen one is new, and the marker moves to the newest of those. EQUAL counts,
        // because host times have one-second resolution and nothing here orders two reviews of one second (a spurious wake is
        // accepted over a missed review). A review with no time is not newer.
        const seenAt = observed.seenReviewSubmittedAt ?? 0;
        const later = reviewsByOthers(observed)
            .filter((other) => (other.submittedAt ?? 0) >= seenAt)
            .toSorted((a, b) => (b.submittedAt ?? 0) - (a.submittedAt ?? 0));

        if (later[0] !== undefined) {
            next.reviewId = later[0].id;

            if (!owed.includes("review")) {
                owed.push("review");
            }
        }
    } else if (left) {
        // The seen review is not in the list. Complete list, or the review was found deleted: nothing newer can be told by position, so
        // re-baseline silently on the newest review by someone else, or clear the marker when there is none (the next review by someone
        // else then wakes the thread).
        next.reviewId = review?.id;
    } else if (newer.length > 0) {
        next.reviewId = newer[0]?.id;

        if (!owed.includes("review")) {
            owed.push("review");
        }
    }

    if (owed.length === 0) {
        delete next.pending;

        return { action: "none", state: next };
    }

    return deliver(previous, next, owed, now);
};

/** What is owed: kept pending inside the cooldown, else one wake. */
const deliver = (previous: PullRequestWatchState, next: PullRequestWatchState, owed: WatchWakeReason[], now: number): WatchDecision => {
    // Cooldown first: what is owed waits, with its markers recorded, and is delivered on a later read.
    if (previous.lastWakeAt !== undefined && now - previous.lastWakeAt < PR_WATCH_WAKE_COOLDOWN_MS) {
        return { action: "none", state: { ...next, pending: owed } };
    }

    return {
        action: "wake",
        reasons: owed,
        state: { ...next, lastWakeAt: now, pending: undefined, wakes: (previous.wakes ?? 0) + 1 },
    };
};

type StoredWatchBase = Omit<PullRequestWatchState, "pending">;

/** The `watch` object of a `pullRequestThreads` row: the decision's stored keys plus the watch's own lifecycle. */
export type StoredWatch = StoredWatchBase & { startedAt: number; stoppedAt?: number };

const withoutUndefined = <T extends Record<string, unknown>>(value: T): T =>
    Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T;

/** Maps a decision's state to the row's two stored fields: `watch` (no `pending`) and `watchPending`. */
export const storedWatchOf = (state: StoredWatch & { pending?: WatchWakeReason[] }): { watch: StoredWatch; watchPending: WatchWakeReason[] | undefined } => {
    const { pending, ...watch } = state;

    return { watch: withoutUndefined(watch), watchPending: pending };
};

/** Maps a row's stored fields back to the decision's state. */
export const stateOf = (row: { watch?: StoredWatch; watchPending?: WatchWakeReason[] }): PullRequestWatchState => {
    const seen: Partial<StoredWatch> = { ...row.watch };

    delete seen.startedAt;
    delete seen.stoppedAt;

    return withoutUndefined({ ...seen, pending: row.watchPending });
};
