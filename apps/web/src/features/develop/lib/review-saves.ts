/** The saves of the review draft, shared by every control that writes it: the review panel and the approve button in the header. */

/**
 * The saves of each review draft (account, repository and pull request), one queue for all panels: a panel that is gone (the reviewer
 * opened another pull request and came back) still has saves to run, and they must not run after a save the new panel asked for later.
 */
const saveQueues = new Map<string, Promise<boolean>>();

/** Whether every save of `key` since it was last idle was stored. */
export const savesOf = (key: string): Promise<boolean> => saveQueues.get(key) ?? Promise.resolve(true);

/** Runs a save once the earlier ones of `key` are done. Resolves to whether it was stored. */
export const queueSave = (key: string, run: () => Promise<boolean>): Promise<boolean> => {
    const earlier = savesOf(key);
    const saved = earlier.then(run);
    // The queue answers for every save since it was last idle, not only the last one: a verdict save that failed is not made good by a
    // summary save queued behind it, and a review submitted then would post the verdict that was stored before.
    const tail = Promise.all([earlier, saved.catch(() => false)]).then(([before, now]) => before && now);

    saveQueues.set(key, tail);
    // Forgets the key once nothing is waiting behind this save, so the map does not grow with every pull request opened.
    void tail.finally(() => {
        if (saveQueues.get(key) !== tail) {
            return;
        }

        saveQueues.delete(key);
    });

    return saved;
};

/** Whether a save of `key` is still running or waiting. */
export const hasQueuedSaves = (key: string): boolean => saveQueues.has(key);

/** The queue of one account's draft for one pull request. */
export const reviewQueueKey = (userId: string | undefined, address: { number: number; repository: string }): string =>
    JSON.stringify([userId, address.repository, address.number]);
