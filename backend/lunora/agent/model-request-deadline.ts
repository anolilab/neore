/**
 * The time a model request may take under its claim. A claim of `agent/model-requests.ts` is never stretched, so the request is timed from
 * the claim, not from the call: the setup between the two never pushes the call past the claim's end, and the request is over, answered or
 * cut off, a margin before the claim lapses.
 */
import { internal } from "../_generated/internal";
import type { ActionCtx } from "../_generated/server";

/** What a request leaves unused before its claim lapses. */
export const REQUEST_CLAIM_MARGIN_MS = 20_000;

/** A claim as its holder has it: when it was taken and how long it lives if nothing ends it. */
export interface HeldClaim {
    claimedAt: number;
    ttlMs: number;
}

/** How long a request under `claim` may run as of `now`: at most `capMs`, and never past {@link REQUEST_CLAIM_MARGIN_MS} before the claim lapses. `null` when nothing is left. */
export const requestBudgetMs = (claim: HeldClaim, capMs: number, now: number = Date.now()): number | null => {
    const left = claim.claimedAt + claim.ttlMs - now - REQUEST_CLAIM_MARGIN_MS;

    return left > 0 ? Math.min(capMs, left) : null;
};

/** Runs `call` with a signal that aborts when the request's budget is spent; throws, and makes no call, when none is left. */
export const withRequestBudget = async <T>(claim: HeldClaim, capMs: number, call: (abortSignal: AbortSignal) => Promise<T>): Promise<T> => {
    const budget = requestBudgetMs(claim, capMs);

    if (budget === null) {
        throw new Error("The claim of this model request has too little time left to send it.");
    }

    // A timer backs `AbortSignal.timeout`, so the abort also fires where the runtime does not run that signal's own timer.
    const timer = new AbortController();
    const handle = setTimeout(() => timer.abort(new DOMException("The request ran past its budget.", "TimeoutError")), budget);

    try {
        return await call(AbortSignal.any([AbortSignal.timeout(budget), timer.signal]));
    } finally {
        clearTimeout(handle);
    }
};

/**
 * Throws unless the claim `(scope, key)` taken at `claimedAt` still stands. Asked right before the request is sent: a path that closed the
 * chat meanwhile cancelled the claim (`agent/model-requests.ts`), and the text is then not sent.
 */
export const assertClaimHeld = async (ctx: Pick<ActionCtx, "runQuery">, claim: { claimedAt: number; key: string; scope: string }): Promise<void> => {
    if (!(await ctx.runQuery(internal.lib.claim_once.claimHeld, claim))) {
        throw new Error("The chat was closed to model requests before this one was sent.");
    }
};
