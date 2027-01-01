import { settleQuietly } from "../offline/quietly";

/**
 * How long an early read stays good. A launch takes the read within seconds; a process that a push started with no screen
 * may be opened minutes later, after the same push's work cleared a revoked sign-in, and must read the store again.
 */
export const EARLY_READ_MAX_AGE_MS = 10_000;

/**
 * A read begun ahead of the code that needs it and handed over at most once. `take` gives back what the early read found; when
 * that read was never begun, failed, is older than {@link EARLY_READ_MAX_AGE_MS}, or was already taken, it runs `fallback`, the
 * read the caller would have made itself.
 */
export const createEarlyRead = <T>(read: () => Promise<T>, now: () => number = Date.now) => {
    let early: Promise<T> | undefined;
    let startedAt = 0;
    let isSpent = false;

    return {
        /** Begins the read unless it began, or was taken, already. A read that throws at once is the same as one that rejects. */
        start: (): Promise<T> | undefined => {
            if (early !== undefined || isSpent) {
                return undefined;
            }

            startedAt = now();

            try {
                early = read();
            } catch (error: unknown) {
                early = Promise.reject(error);
            }

            // A rejection is seen by `take`, which falls back; nobody else is waiting to hear of it.
            settleQuietly(early);

            return early;
        },
        take: async (fallback: () => Promise<T>): Promise<T> => {
            const taken = early;
            const isStale = now() - startedAt > EARLY_READ_MAX_AGE_MS;

            early = undefined;
            isSpent = true;

            if (taken === undefined || isStale) {
                return await fallback();
            }

            try {
                return await taken;
            } catch {
                return await fallback();
            }
        },
    };
};

export interface LaunchReadsDependencies<User extends { id: string }> {
    /** Opens the offline copy for this account (migration, second file, owner). The provider binds it again and is the fallback. */
    bindCache: (userId: string) => Promise<void>;
    /** The stored user as the launch begins it: a store that cannot be read rejects. */
    readUser: () => Promise<User | null>;
    /** The read the provider makes when the early one did not happen, failed, or is spent. */
    readUserAgain: () => Promise<User | null>;
}

/**
 * What the first screen always waits on, begun once at the start of a launch: the stored user, and, once that names an account, the
 * offline copy opened and bound to it. Nothing is read from the copy before its account is known, and no rows are held: the chat
 * list reads them itself, from a database that is already open. Each result is handed over once, so no later sign-in can get an
 * earlier one's.
 */
export const createLaunchReads = <User extends { id: string }>(
    { bindCache, readUser, readUserAgain }: LaunchReadsDependencies<User>,
    now: () => number = Date.now,
) => {
    const user = createEarlyRead(readUser, now);

    return {
        start: (): void => {
            const reading = user.start();

            if (reading !== undefined) {
                settleQuietly(async () => {
                    const stored = await reading;

                    if (stored !== null) {
                        await bindCache(stored.id);
                    }
                });
            }
        },
        takeStoredUser: (): Promise<User | null> => user.take(readUserAgain),
    };
};
