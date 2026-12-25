import type { SavedDraft } from "@/offline/types";

import type { DraftStore } from "./draft-store";

/** The key of the draft of a chat that has no thread yet: there is one such box on the phone, whichever new chat it opens. */
export const NEW_CHAT_DRAFT_KEY = "new";

/** How long a change waits before it is written: a keystroke never writes by itself, and a long typing run writes once a delay. */
export const DRAFT_SAVE_DELAY_MS = 1000;

/** Where a chat's unsent words are kept (`ScopedCache.loadDraft`, `saveDraft`: the account's own offline cache). */
export interface DraftStorage {
    load: (key: string) => Promise<SavedDraft | undefined>;
    save: (key: string, draft: SavedDraft | undefined) => Promise<void>;
}

export interface SavedDraftOptions {
    /** Whether the chat may keep a draft: not once the server refused it (locked, deleted, no longer shared). */
    canSave: () => boolean;
    delayMs?: number;
    draft: DraftStore;
    /** Whether words are already a returned prompt of this chat: shown there, they are not a draft too. */
    isDuplicate: (text: string) => boolean;
    key: string;
    /** The text as it may be written: secrets as tokens, or `undefined` for a text that cannot be checked (not written). */
    storable: (text: string) => string | undefined;
    storage: DraftStorage;
}

export interface SavedDraftHandle {
    /** Writes now what is waiting to be written (the app goes to the background). */
    flush: () => void;
    /** Puts the saved words in an empty box. Words typed meanwhile are kept, and the saved ones go with the next write. */
    restore: () => Promise<void>;
    /** Ends it. `discard` removes the saved draft (the box moved to another chat's key); otherwise what is waiting is written. */
    stop: (options?: { discard?: boolean }) => void;
}

/**
 * Keeps a message box's words across leaving the chat and an app restart. A change is written after {@link DRAFT_SAVE_DELAY_MS},
 * once per delay however much is typed; an emptied box (sent, or cleared) removes the draft at once, and leaving or backgrounding writes
 * what is waiting. What is written is `storable`, so a secret in the box never reaches the disk.
 */
export const keepDraft = ({ canSave, delayMs = DRAFT_SAVE_DELAY_MS, draft, isDuplicate, key, storable, storage }: SavedDraftOptions): SavedDraftHandle => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let isDirty = false;
    let isStopped = false;
    let isRestoring = false;
    // Writes in the order they were asked for, whatever one of them takes.
    let tail: Promise<void> = Promise.resolve();

    const saveAfter = async (before: Promise<void>, draftToKeep: SavedDraft | undefined) => {
        await before;

        try {
            await storage.save(key, draftToKeep);
        } catch {
            // The words are still in the box; a write that failed is not worth a crash.
        }
    };

    const enqueue = (draftToKeep: SavedDraft | undefined) => {
        tail = saveAfter(tail, draftToKeep);
    };

    const cancelTimer = () => {
        if (timer === undefined) {
            return;
        }

        clearTimeout(timer);
        timer = undefined;
    };

    const write = () => {
        cancelTimer();
        isDirty = false;

        if (!canSave()) {
            return;
        }

        const text = draft.get();
        const stored = text === "" ? undefined : storable(text);
        const draftFrom = draft.draftFrom();

        enqueue(stored === undefined ? undefined : { text: stored, ...draftFrom !== undefined && { draftFrom } });
    };

    const schedule = () => {
        timer ??= setTimeout(write, delayMs);
    };

    const unsubscribe = draft.subscribe(() => {
        if (isRestoring) {
            return;
        }

        isDirty = true;

        if (draft.get() === "") {
            write();
        } else {
            schedule();
        }
    });

    // Words already in the box (it moved to this chat's key) are this chat's now.
    if (draft.get() !== "") {
        isDirty = true;
        schedule();
    }

    return {
        flush: () => {
            if (isDirty) {
                write();
            }
        },
        restore: async () => {
            let saved: SavedDraft | undefined;

            try {
                saved = await storage.load(key);
            } catch {
                return;
            }

            if (saved === undefined || isStopped) {
                return;
            }

            if (isDuplicate(saved.text)) {
                enqueue(undefined);

                return;
            }

            if (draft.get() !== "") {
                return;
            }

            isRestoring = true;

            try {
                if (saved.draftFrom === undefined) {
                    draft.set(saved.text);
                } else {
                    draft.fill(saved.text, saved.draftFrom);
                }
            } finally {
                isRestoring = false;
            }
        },
        stop: ({ discard = false } = {}) => {
            isStopped = true;
            unsubscribe();

            if (discard) {
                cancelTimer();
                isDirty = false;
                enqueue(undefined);
            } else if (isDirty) {
                write();
            }

            cancelTimer();
        },
    };
};
