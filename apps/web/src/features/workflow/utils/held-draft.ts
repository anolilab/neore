/**
 * Apart from the editor (and from `held-draft-store.ts`, which reads and writes what is kept), so the sign-out path that drops it
 * (`dropStoredDrafts`) and a workflow's deletion, which every page loads, do not bring the editor with them.
 */
const KEY_PREFIX = "neore-workflow-held:";

/** Counts the clean-ups (sign-out): an editor that was open before one does not write its drafts after it. */
const cleanups = { count: 0 };

export const cleanupCount = (): number => cleanups.count;

export const heldDraftKey = (userId: string, projectId: string): string => `${KEY_PREFIX}${userId}:${projectId}`;

/** Removes what this device keeps of one workflow's steps waiting for a choice: the workflow is gone. */
export const dropHeldDraft = (userId: string, projectId: string): void => {
    try {
        globalThis.localStorage.removeItem(heldDraftKey(userId, projectId));
    } catch {
        // Blocked storage holds nothing to remove.
    }
};

/** Removes what this device keeps of `userId`'s steps waiting for a choice; every account's when it is undefined. */
export const dropHeldDrafts = (userId?: string): void => {
    cleanups.count += 1;
    const prefix = userId === undefined ? KEY_PREFIX : `${KEY_PREFIX}${userId}:`;

    try {
        for (const key of Object.keys(globalThis.localStorage)) {
            if (key.startsWith(prefix)) {
                globalThis.localStorage.removeItem(key);
            }
        }
    } catch {
        // Blocked storage holds nothing to remove.
    }
};
