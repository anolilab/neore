/** The timing rules of the background refresh and of the use stamp it depends on; no imports, so the store and the runtime share one copy. */

/** A grant's `lastUsedAt` is written at most this often, so a busy run does not write a row per message. */
export const LAST_USED_WRITE_INTERVAL_MS = 60 * 60 * 1000;

/** The background refresh renews a token that expires within this long, or has already expired. */
export const REFRESH_AHEAD_MS = 30 * 60 * 1000;

/** A grant no run has taken a token from for this long is left alone: a refresh would spend a token for a connector nobody uses. */
export const RECENT_USE_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

/** After the refresh picked a grant up, it waits this long before picking it up again, whatever the outcome. */
export const REFRESH_RETRY_AFTER_MS = 15 * 60 * 1000;

/** With the flag off, the job pushes the grants it was handed this far out, so an off flag costs one job and one flag read per grant batch every few hours, not every pass. */
export const FLAG_OFF_DEFER_MS = 6 * 60 * 60 * 1000;

/** The `refreshAttemptedAt` that keeps a grant out of the sweep until `FLAG_OFF_DEFER_MS` from `now`. */
export const deferredAttemptAt = (now: number): number => now + FLAG_OFF_DEFER_MS - REFRESH_RETRY_AFTER_MS;

/**
 * How long one caller holds the right to exchange a grant's refresh token. Longer than the token request's own deadline (20 seconds), the tries to save its
 * answer and the first queued ones ({@link LATE_RETRY_MS}): until the new pair is stored, whoever got the lease would send a token that is spent.
 * A holder that died still frees the grant.
 */
export const REFRESH_LEASE_MS = 3 * 60 * 1000;

/**
 * A grant whose every refresh the provider refused, for this long and at least this often, is over, whatever the provider calls it: the
 * person is asked to sign in again. A refusal that passes (an app being set up anew, a policy being changed) has a day to do so.
 */
export const REFUSED_FOR_GOOD_AFTER_MS = 24 * 60 * 60 * 1000;
export const REFUSED_FOR_GOOD_COUNT = 5;

/** Pure: whether refusals that began at `since` and were `count` in a row are for good. */
export const isRefusedForGood = (refusals: { count: number; since: number }, now: number): boolean =>
    refusals.count >= REFUSED_FOR_GOOD_COUNT && now - refusals.since >= REFUSED_FOR_GOOD_AFTER_MS;

/** The pauses between the tries to save a renewed pair where it was renewed. */
export const SAVE_RETRY_MS = [250, 1000, 3000];

/** The delays of the queued tries that follow, for a save and for a revocation alike. All but the last two fall inside the lease. */
export const LATE_RETRY_MS = [2000, 5000, 15_000, 30_000, 60_000, 5 * 60_000, 30 * 60_000];

/** A caller that finds another one mid-exchange and has no usable token waits this long, up to `LEASE_POLLS` times, for the new pair to be stored. */
export const LEASE_POLL_MS = 1000;
export const LEASE_POLLS = 3;

/** Grants one pass of one shard picks up. */
export const REFRESH_BATCH = 50;

/** `error` is a failed refresh a later one may mend, which runs retry too; `expired` and `disconnected` need the person. */
export const isRefreshableStatus = (status: string): boolean => status === "connected" || status === "error";

/** Pure: whether the background refresh should pick this grant up now. Pinned by `refresh-sweep.test.ts`. */
export const isDueForBackgroundRefresh = (
    row: {
        connectedAt: number;
        hasRefreshToken?: boolean;
        lastUsedAt?: number;
        refreshAttemptedAt?: number;
        status: string;
        tokenExpiresAt?: number;
    },
    now: number,
): boolean => {
    if (!isRefreshableStatus(row.status) || row.hasRefreshToken !== true || row.tokenExpiresAt === undefined) {
        return false;
    }

    if (row.tokenExpiresAt >= now + REFRESH_AHEAD_MS) {
        return false;
    }

    // A grant never used since the stamp existed counts from when it was connected.
    if (Math.max(row.lastUsedAt ?? 0, row.connectedAt) <= now - RECENT_USE_WINDOW_MS) {
        return false;
    }

    return row.refreshAttemptedAt === undefined || row.refreshAttemptedAt <= now - REFRESH_RETRY_AFTER_MS;
};
