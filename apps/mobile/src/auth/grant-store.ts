import type { GrantStore, GrantUser } from "./grant";

// No value imports: the launch reads start from here (`src/launch`), before the rest of the bundle has loaded.

/**
 * `store` with every read, write and clear run one at a time, in the order they were asked for. The secure store has no
 * compare-and-delete, but every writer of the grant is in this process, so a queue makes `clearIfCurrent` atomic: a
 * sign-in's `set` asked for while a refused mint checks and clears waits until that is done, and survives it.
 */
export const serializeGrantStore = (store: GrantStore): GrantStore => {
    let tail: Promise<unknown> = Promise.resolve();
    const queued = <T>(step: () => Promise<T>): Promise<T> => {
        const run = (async () => {
            try {
                await tail;
            } catch {
                // An earlier step's failure is its own caller's; the queue moves on.
            }

            return await step();
        })();

        tail = run;

        return run;
    };

    return {
        clear: () => queued(() => store.clear()),
        clearIfCurrent: (token) =>
            queued(async () => {
                const current = await store.get();

                if (current?.token === token) {
                    await store.clear();
                }
            }),
        get: () => queued(() => store.get()),
        set: (grant) => queued(() => store.set(grant)),
    };
};

/** The stored user, or null when there is none; a store that cannot be read rejects. */
export const readStoredUserOrThrow = async (store: GrantStore): Promise<GrantUser | null> => {
    const stored = await store.get();

    // eslint-disable-next-line unicorn/no-null -- `AuthProvider`'s user state is `GrantUser | null`
    return stored?.user ?? null;
};

/**
 * The stored user, or null when there is none or the store cannot be read. A failed read must not
 * stop the caller: the access token is already valid, so the session carries on without a profile.
 */
export const readStoredUser = async (store: GrantStore): Promise<GrantUser | null> => {
    try {
        return await readStoredUserOrThrow(store);
    } catch {
        // eslint-disable-next-line unicorn/no-null -- same contract as above
        return null;
    }
};
