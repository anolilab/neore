import { draftClearMarks } from "@/features/chat/split/draft-clear-marks";

import type { HeldStep } from "./sync-engine";

/** Apart from the editor, so the sign-out path that drops it (`dropStoredDrafts`), which every page loads, does not bring the editor with it. */
const KEY_PREFIX = "neore-workflow-held:";

/** Counts the clean-ups (sign-out): an editor that was open before one does not write its drafts after it. */
const cleanups = { count: 0 };

/** What an editor knew of the clean-ups when it opened: a clear made since, here or in another tab, ends its right to write. */
export interface DraftSession {
    count: number;
    marks: string[];
}

export const openDraftSession = (userId: string): DraftSession => {
    return { count: cleanups.count, marks: draftClearMarks(userId) };
};

const isLive = (userId: string, since: DraftSession): boolean =>
    since.count === cleanups.count && draftClearMarks(userId).every((mark, index) => mark === "" || mark === since.marks[index]);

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

/**
 * Keeps the steps waiting for a choice, merged by step into what is there: a tab that holds other steps than this one keeps its own, and only the
 * steps named in `chosen` (ones this tab had kept and the person has since chosen) are taken out. Says whether it could: blocked or full storage
 * keeps nothing new, and the older version is removed rather than left to be offered later as if it were the latest.
 */
export const writeHeldDraft = (
    userId: string,
    projectId: string,
    held: ReadonlyArray<HeldStep>,
    chosen: ReadonlyArray<string> = [],
    since?: DraftSession,
): boolean => {
    // The page was open when the drafts were cleaned up (sign-out): what it would keep now is not the next sign-in's to find.
    if (since !== undefined && !isLive(userId, since)) {
        return true;
    }

    const key = keyOf(userId, projectId);

    try {
        const mine = new Set([...held.map((item) => item.id), ...chosen]);
        const next = [...readHeldDraft(userId, projectId).filter((item) => !mine.has(item.id)), ...held];

        if (next.length === 0) {
            globalThis.localStorage.removeItem(key);
        } else {
            globalThis.localStorage.setItem(key, JSON.stringify(next));
        }

        return true;
    } catch {
        try {
            globalThis.localStorage.removeItem(key);
        } catch {
            // Blocked storage holds nothing to remove.
        }

        return held.length === 0;
    }
};

/** Removes what this device keeps of one workflow's steps waiting for a choice: the workflow is gone. */
export const dropHeldDraft = (userId: string, projectId: string): void => {
    try {
        globalThis.localStorage.removeItem(keyOf(userId, projectId));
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
