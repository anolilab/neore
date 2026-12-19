import { createContext } from "react";

/** A control of a comment box that can hold keyboard focus. */
export type ComposerControl = "cancel" | "save" | "textarea";

/** One pending comment's edit in progress: its text, whether a save is under way, and why the last save was refused. */
export interface DraftEdit {
    error: string | null;
    pending: boolean;
    text: string;
    /** Names this session of editing: a save that finishes after the edit was closed or opened again must not touch the newer one. */
    token: number;
}

/**
 * The edits in progress, outside the cards that show them. A push can move a card to another place in the list (under its
 * line, or apart as an earlier revision's) and so mount it again: the card that is mounted reads its edit from here and
 * so shows the same text, the same pending state and the result of a save the earlier card started.
 */
export const createDraftEditStore = () => {
    const edits = new Map<string, DraftEdit>();
    const listeners = new Map<string, Set<() => void>>();
    // Editors that were opened by the person, or held focus when they were replaced, and have not mounted since: the control to focus.
    const focusWanted = new Map<string, ComposerControl>();
    let lastToken = 0;

    const publish = (key: string, next: DraftEdit | undefined) => {
        if (next === undefined) {
            edits.delete(key);
        } else {
            edits.set(key, next);
        }

        const forKey = listeners.get(key) ?? [];

        for (const listener of forKey) {
            listener();
        }
    };

    return {
        /** Ends the edit, unless it is saving. */
        close: (key: string) => {
            if (edits.get(key)?.pending === true) {
                return;
            }

            focusWanted.delete(key);
            publish(key, undefined);
        },
        change: (key: string, text: string) => {
            const current = edits.get(key);

            if (current !== undefined && !current.pending) {
                publish(key, { ...current, text });
            }
        },
        get: (key: string): DraftEdit | undefined => edits.get(key),
        /** How many keys still have a listener. */
        watchedKeys: (): number => listeners.size,
        /** Marks that the editor which held focus (on `control`) is going, so the one that replaces it takes focus on the same control. */
        keepFocus: (key: string, control: ComposerControl) => {
            if (edits.has(key)) {
                focusWanted.set(key, control);
            }
        },

        /** Starts an edit the person asked for: its text area takes focus. */
        open: (key: string, text: string) => {
            lastToken += 1;
            focusWanted.set(key, "textarea");
            publish(key, { error: null, pending: false, text, token: lastToken });
        },

        /**
         * Saves the text of an edit. The edit stays, disabled, while `submit` runs, whichever editor shows it; a refusal (or a throw,
         * which reads as `fallback`) keeps the text and shows the reason; success ends the edit, but only when it is still the session
         * that was saved, with the text that was saved.
         */
        save: async (key: string, submit: (text: string) => Promise<string | null>, fallback: string): Promise<void> => {
            const current = edits.get(key);

            if (current === undefined || current.pending) {
                return;
            }

            const { text, token } = current;

            publish(key, { ...current, error: null, pending: true });

            let failure: string | null;

            try {
                failure = await submit(text);
            } catch {
                failure = fallback;
            }

            const now = edits.get(key);

            if (now?.token !== token) {
                return;
            }

            if (failure === null && now.text === text) {
                focusWanted.delete(key);
                publish(key, undefined);
            } else {
                publish(key, { ...now, error: failure, pending: false });
            }
        },
        subscribe: (key: string, listener: () => void): (() => void) => {
            const forKey = listeners.get(key) ?? new Set<() => void>();

            forKey.add(listener);
            listeners.set(key, forKey);

            return () => {
                forKey.delete(listener);

                // A key nobody watches keeps no entry: cards that come and go under new keys must not pile them up.
                if (forKey.size === 0 && listeners.get(key) === forKey) {
                    listeners.delete(key);
                }
            };
        },

        /** The control of the editor that mounts now to focus, if it takes focus at all; asking spends the answer. */
        takeFocus: (key: string): ComposerControl | undefined => {
            const control = focusWanted.get(key);

            focusWanted.delete(key);

            return control;
        },
    };
};

export type DraftEditStore = ReturnType<typeof createDraftEditStore>;

/** The edits of one files list. `null` outside it: a card then keeps its own. */
export const DraftEditsContext = createContext<DraftEditStore | null>(null);

/** Names one pending comment's edit, whichever commit the page is on. */
export const draftEditKey = (commitId: string, path: string, commentId: string): string => `${commitId}\u{0}${path}\u{0}${commentId}`;
