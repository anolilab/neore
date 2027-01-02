import type { HeldStep } from "./sync-engine";

/** Apart from the editor, so the sign-out path that drops it (`dropStoredDrafts`), which every page loads, does not bring the editor with it. */
const KEY_PREFIX = "neore-workflow-held:";

const keyOf = (userId: string, projectId: string): string => `${KEY_PREFIX}${userId}:${projectId}`;

const isHeldStep = (value: unknown): value is HeldStep => {
    const item = value as Partial<HeldStep> | null;

    return typeof item === "object" && item !== null && typeof item.id === "string" && typeof item.kind === "string" && "mine" in item && "theirs" in item;
};

/** What this device kept of the steps of `projectId` that waited for `userId`'s choice when they left. */
export const readHeldDraft = (userId: string, projectId: string): HeldStep[] => {
    try {
        const parsed: unknown = JSON.parse(globalThis.localStorage.getItem(keyOf(userId, projectId)) ?? "[]");

        return Array.isArray(parsed) ? parsed.filter((item: unknown) => isHeldStep(item)) : [];
    } catch {
        return [];
    }
};

/** Keeps the steps waiting for a choice, or nothing when there are none. Says whether it could: blocked or full storage keeps nothing. */
export const writeHeldDraft = (userId: string, projectId: string, held: ReadonlyArray<HeldStep>): boolean => {
    try {
        if (held.length === 0) {
            globalThis.localStorage.removeItem(keyOf(userId, projectId));
        } else {
            globalThis.localStorage.setItem(keyOf(userId, projectId), JSON.stringify(held));
        }

        return true;
    } catch {
        return held.length === 0;
    }
};

/** Removes what this device keeps of `userId`'s steps waiting for a choice; every account's when it is undefined. */
export const dropHeldDrafts = (userId?: string): void => {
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
