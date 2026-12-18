/** Tries of the progress record's write at a guest's hand-over ({@link handOverGuestMerge}). */
export const HAND_OVER_RECORD_TRIES = 2;

/**
 * A guest's merge handed over at its conversion (`auth.ts#onGuestConverted`): `record` writes its progress record
 * (`lib/account-merge.ts#recordGuestMerge`), tried again once, then `queue` sends its first job. The job goes even when the record could
 * not be written (its first lease writes the record too), but that failure is then thrown: the caller keeps what lets it
 * hand the merge over again (`auth/guest-conversion.ts` keeps its pending hand-over for the next sign-in, and a repeat is
 * safe: the record keeps its progress, the lease runs one delivery at a time). A merge is never left with neither a record
 * nor a failure someone sees.
 *
 * When the record cannot be written, `markGuest` writes the guest's `merging` marker in a call of its own before the job is queued, so an
 * admin cleanup cannot start on the guest before the merge marks it. If that write fails too, the hand-over throws before the job is
 * queued: the caller retries the conversion, and no job runs unguarded.
 */
export const handOverGuestMerge = async (record: () => Promise<unknown>, queue: () => Promise<void>, markGuest?: () => Promise<unknown>): Promise<void> => {
    let failure: { error: unknown } | null = null;

    for (let attempt = 1; attempt <= HAND_OVER_RECORD_TRIES; attempt += 1) {
        try {
            await record();
            failure = null;

            break;
        } catch (error) {
            failure = { error };
        }
    }

    // The guest's marker alone, when the record could not be written. If that fails too, the hand-over throws before the job is queued: the
    // conversion is refused and tried again, so no job runs with the guest unmarked and no cleanup window opens.
    if (failure !== null && markGuest !== undefined) {
        await markGuest();
    }

    await queue();

    if (failure !== null) {
        throw failure.error;
    }
};

/** How long a pending retry record waits for the destination's next sign-in; the same as the password path's (`auth/guest-conversion.ts`). */
export const RETRY_RECORD_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** The only place the retry records' identifiers are built. Both live in better-auth's `verification` store. */
export const guestRetryIdentifier = (guestId: string): string => `guest-merge-retry:guest:${guestId}`;
/** The prefix every pending guest's row of one destination starts with (listed with `starts_with`). The trailing colon keeps one destination's prefix from matching another's. */
export const destinationRetryPrefix = (destinationId: string): string => `guest-merge-retry:destination:${destinationId}:`;
/** The first string after every identifier that starts with the prefix: the prefix's last ':' becomes ';'. Lets the prefix be a range scan on the identifier index. */
export const destinationRetryUpperBound = (destinationId: string): string => `${destinationRetryPrefix(destinationId).slice(0, -1)};`;
/** One row per (destination, guest), so a second guest converting into the same destination never replaces the first's. */
export const destinationRetryIdentifier = (destinationId: string, guestId: string): string => `${destinationRetryPrefix(destinationId)}${guestId}`;

/** The slice of better-auth's internal adapter the retry records use. `remove` is a no-op for an identifier that is not there. */
export interface RetryRecordStore {
    create: (row: { expiresAt: Date; identifier: string; value: string }) => Promise<unknown>;
    remove: (identifier: string) => Promise<unknown>;
}

export interface RetryRecordLogger {
    error: (message: string, error: unknown) => void;
}

/** A hand-over failed and no retry record was written either: nothing will finish it, so the sign-in must fail and the guest stay. */
export class UnrecoverableHandOverError extends Error {
    public constructor(cause: unknown) {
        super("The guest's hand-over failed and no retry record could be written", { cause });
        this.name = "UnrecoverableHandOverError";
    }
}

/** The guest id a destination's retry record names, or `undefined` for a value this module did not write. */
export const parseRetryGuestId = (value: string): string | undefined => {
    try {
        const parsed = JSON.parse(value) as { guestId?: unknown } | null;

        return typeof parsed?.guestId === "string" ? parsed.guestId : undefined;
    } catch {
        return undefined;
    }
};

/** Deletes both records of one guest's pending merge, and no other guest's. A failure is logged, not thrown: the expiry bounds a record that stays. */
export const clearRetryRecord = async (store: RetryRecordStore, guestId: string, destinationId: string, log: RetryRecordLogger): Promise<void> => {
    for (const identifier of [guestRetryIdentifier(guestId), destinationRetryIdentifier(destinationId, guestId)]) {
        try {
            await store.remove(identifier);
        } catch (error) {
            log.error(`[auth] clearing the retry record ${identifier} failed; it lapses on its own:`, error);
        }
    }
};

/**
 * Runs a guest's hand-over with its retry records written first: the guest's (read by the admin cleanup, which then keeps the guest) and
 * the destination's (read at the destination's next sign-in, which hands the guest over again). Both are cleared when the hand-over
 * succeeds and kept when it throws. A record that cannot be written is logged and the hand-over still runs: that narrows the gap (a hand-over
 * that then fails too is kept with nothing to retry it) but does not close it: that case throws {@link UnrecoverableHandOverError}, which the
 * caller lets fail the sign-in. A hand-over that fails with the records written throws its own error.
 */
export const withRetryRecord = async (
    store: RetryRecordStore,
    guestId: string,
    destinationId: string,
    log: RetryRecordLogger,
    handOver: () => Promise<void>,
    now: () => number = Date.now,
): Promise<void> => {
    const expiresAt = new Date(now() + RETRY_RECORD_TTL_MS);

    let recorded = true;

    try {
        // Delete this guest's own rows first: a repeat conversion of the same guest replaces its record, never stacks one.
        // Other guests' rows of the same destination are left alone.
        await store.remove(guestRetryIdentifier(guestId));
        await store.remove(destinationRetryIdentifier(destinationId, guestId));
        await store.create({ expiresAt, identifier: guestRetryIdentifier(guestId), value: JSON.stringify({ destinationId }) });
        await store.create({ expiresAt, identifier: destinationRetryIdentifier(destinationId, guestId), value: JSON.stringify({ guestId }) });
    } catch (error) {
        recorded = false;
        log.error(`[auth] writing the retry record for guest ${guestId} failed; a failed hand-over will not be retried:`, error);
    }

    try {
        await handOver();
    } catch (error) {
        // Records kept: the destination's next session finishes the hand-over, so the original error stands for the caller to log.
        if (recorded) {
            throw error;
        }

        throw new UnrecoverableHandOverError(error);
    }

    await clearRetryRecord(store, guestId, destinationId, log);
};
