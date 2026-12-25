/**
 * Submitting a review as one unit, with every effect injected so a test needs no
 * database, token or host. The order is the invariant:
 *
 * 1. CLAIM the draft, so a second device or tab cannot post the same review.
 * 2. Post it with ONE host call.
 * 3. Only when the host confirmed the review, CLEAR the draft (`finish`).
 *
 * Whatever else happens the draft stays and the claim is released, so a refusal
 * (`rejected`), a host that cannot be reached, or an answer that never came
 * (`unconfirmed`, the host may already have the review) all leave the reviewer
 * with their words.
 *
 * A host without a batched review takes it in parts, so it can stop half way (`SubmittedReview.stopped`). The comments it holds
 * by then leave the draft with the claim, and the rest stays: submitting again posts only what is still missing.
 */
import type { DraftComment, SubmitBlocker } from "./draft-logic";
import { submitBlocker } from "./draft-logic";
import type { ReviewSubmission, StoppedReview, SubmittedReview } from "./types";
import type { WriteOutcome } from "./write-host";
import { outcomeOfFailure } from "./write-host";

/** How often clearing a posted draft is tried before it is left to the lease. */
const FINISH_ATTEMPTS = 3;

/** Why a review stopped half way, where the host gave no reason of its own. */
const STOP_REASONS: Record<string, string> = {
    forbidden: "The host did not allow the next part.",
    host_error: "The host could not be reached for the next part.",
    needs_reconnect: "Your sign-in ended before the next part.",
    not_found: "The host no longer found the pull request.",
    rate_limited: "The host asked to wait before the next part.",
};

export interface ClaimedDraft {
    body: string;
    comments: DraftComment[];
    commitId: string;
    revision: number;
    verdict: ReviewSubmission["verdict"] | null;
}

/** A comment as it was posted: one edited since is not the one the host has. */
export interface SentComment {
    body: string;
    id: string;
}

/** What one submit posted: finishing clears from the draft only what still matches it. */
export interface SentReview {
    body: string;
    comments: SentComment[];
    verdict: ReviewSubmission["verdict"];
}

/** `lease` is what the claim wrote to the row: finish and release act only while the row still holds it. */
export type Claim = { draft: ClaimedDraft; lease: number; status: "claimed" } | { status: "in_progress" } | { status: "no_draft" };

export interface SubmitPorts {
    claim: () => Promise<Claim>;
    /** The draft was posted: take off it what the host received. */
    finish: (revision: number, sent: SentReview, lease: number) => Promise<void>;
    post: (submission: ReviewSubmission) => Promise<WriteOutcome<{ review: SubmittedReview }>>;
    /** Gives the claim back and keeps the draft, without the comments in `posted`: the host has those. */
    release: (lease: number, posted?: SentComment[]) => Promise<void>;
}

export type SubmitOutcome =
    | Exclude<WriteOutcome<{ review: SubmittedReview }>, { status: "ok" }>
    | { reviewUrl: string | null; status: "ok" }
    | { status: "in_progress" | "no_draft" | SubmitBlocker };

const sentOf = (comments: ReadonlyArray<DraftComment>): SentComment[] =>
    comments.map(({ body, id }) => {
        return { body, id };
    });

/** Tries to write down what the host holds, and leaves it to the lease when that keeps failing: posting it twice is worse than waiting. */
const recordSent = async (record: () => Promise<void>): Promise<void> => {
    for (let attempt = 0; attempt < FINISH_ATTEMPTS; attempt += 1) {
        try {
            await record();

            return;
        } catch {
            // Tried again, then left to the lease.
        }
    }
};

/** A review that stopped half way, as the failure that stopped it, with what became of the rest. */
const stoppedOutcome = ({ error, postedComments }: StoppedReview, total: number): Exclude<SubmitOutcome, { status: "ok" }> => {
    const failure = outcomeOfFailure(error);

    if (failure.status === "unconfirmed") {
        return failure;
    }

    const why = (failure.status === "rejected" ? failure.reason : null) ?? STOP_REASONS[failure.status] ?? "The host did not take the next part.";

    return {
        reason: `${String(postedComments.length)} of ${String(total)} comments were posted. The rest of the review is still in your draft. ${why}`,
        status: "rejected",
    };
};

export const submitDraft = async (ports: SubmitPorts): Promise<SubmitOutcome> => {
    const claim = await ports.claim();

    if (claim.status !== "claimed") {
        return { status: claim.status };
    }

    const { draft, lease } = claim;
    const blocker = submitBlocker(draft);

    if (blocker !== null || draft.verdict === null) {
        await ports.release(lease);

        return { status: blocker ?? "needs_verdict" };
    }

    let outcome: WriteOutcome<{ review: SubmittedReview }>;

    try {
        outcome = await ports.post({ body: draft.body, comments: draft.comments, commitId: draft.commitId, verdict: draft.verdict });
    } catch (error) {
        await ports.release(lease);

        throw error;
    }

    if (outcome.status !== "ok") {
        await ports.release(lease);

        return outcome;
    }

    const { stopped, url } = outcome.review;

    if (stopped !== undefined) {
        const posted = sentOf(draft.comments.filter((_comment, index) => stopped.postedComments.includes(index)));

        await recordSent(async () => {
            await ports.release(lease, posted);
        });

        return stoppedOutcome(stopped, draft.comments.length);
    }

    // The host has the review. If clearing the draft fails, that is not a failed submit: telling the
    // person so would have them post the review a second time. Once the lease runs out another submit may
    // claim the draft and post it again, so clearing is retried before it is given up.
    const sent: SentReview = { body: draft.body, comments: sentOf(draft.comments), verdict: draft.verdict };

    await recordSent(async () => {
        await ports.finish(draft.revision, sent, lease);
    });

    return { reviewUrl: url, status: "ok" };
};
