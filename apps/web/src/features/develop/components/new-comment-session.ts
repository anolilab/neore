import type { DiffSide } from "@neore/backend/source-control/types";
import { createContext } from "react";

import type { ComposerControl } from "./draft-edits";

/** One new inline comment being written: where it was opened, the text typed so far, and the save under way for it. */
export interface NewComment {
    /** The line the comment was started from (`lineKey`): extending it to another line keeps this end. */
    anchor: string | undefined;
    /** The base branch the patch was compared with when the comment was opened (or last saved from); its old-side line numbers belong to it. */
    base: string;
    /** The base commit the patch was verified at when the comment was opened, `undefined` when it was not verified. */
    baseSha: string | undefined;

    /**
     * Set once the comment was shown apart from the diff (its line was gone, or its file had no diff): from then on it is never placed
     * under a line again, as a later patch can hold unrelated code at the same side and number.
     */
    detached: boolean;
    error: string | null;
    line: number;
    /** The text of the lines the comment was opened on: a later patch holds the comment's lines only where this text is. */
    lineText: string;
    path: string;
    pending: boolean;
    /** The revision that was on screen when the comment was opened. */
    sha: string;
    side: DiffSide;
    /** The first line of a comment on several, `null` for one on a single line. */
    startLine: number | null;
    text: string;
    /** Names this session: a save that ends after it was closed or opened again must not touch the newer one. */
    token: number;
}

/** Where a new comment is and what revision it was opened on, without its text: it changes only when the session does. */
export interface NewCommentPlace {
    anchor: string | undefined;
    base: string;
    baseSha: string | undefined;
    detached: boolean;
    line: number;
    lineText: string;
    sha: string;
    side: DiffSide;
    startLine: number | null;
    token: number;
}

/**
 * The new comments being written, one per file, outside the diffs and the forms that show them. A refreshed patch can move or
 * drop the line a comment was opened on, and a push can drop the whole file's diff: whichever form is mounted reads the comment from
 * here, so the text, the pending save and its result are one thing, and a save cannot be started twice.
 */
export const createNewCommentStore = () => {
    const sessions = new Map<string, NewComment>();
    const places = new Map<string, NewCommentPlace>();
    const listeners = new Set<() => void>();
    const focusWanted = new Map<string, ComposerControl>();
    // The base each saved comment was written against, by the id the host gave it: the draft that comes back from the host does not say.
    // Replaced, never changed in place, so a view can read it as a snapshot.
    let savedBases: ReadonlyMap<string, { base: string; baseSha: string | undefined }> = new Map();
    let all: NewComment[] = [];
    let lastToken = 0;

    const publish = (path: string, next: NewComment | undefined) => {
        const previous = sessions.get(path);

        if (next === undefined) {
            sessions.delete(path);
        } else {
            sessions.set(path, next);
        }

        // The list names where each comment is, not what it says: a keystroke or a save under way leaves it as it was.
        if (
            previous?.line !== next?.line ||
            previous?.startLine !== next?.startLine ||
            previous?.side !== next?.side ||
            previous?.sha !== next?.sha ||
            previous?.token !== next?.token ||
            previous?.detached !== next?.detached ||
            previous?.baseSha !== next?.baseSha
        ) {
            all = [...sessions.values()];

            if (next === undefined) {
                places.delete(path);
            } else {
                places.set(path, {
                    anchor: next.anchor,
                    base: next.base,
                    baseSha: next.baseSha,
                    detached: next.detached,
                    line: next.line,
                    lineText: next.lineText,
                    sha: next.sha,
                    side: next.side,
                    startLine: next.startLine,
                    token: next.token,
                });
            }
        }

        for (const listener of listeners) {
            listener();
        }
    };

    return {
        /** Ends the session, unless it is saving. */
        close: (path: string) => {
            if (sessions.get(path)?.pending === true) {
                return;
            }

            focusWanted.delete(path);
            publish(path, undefined);
        },
        change: (path: string, text: string) => {
            const current = sessions.get(path);

            if (current !== undefined && !current.pending) {
                publish(path, { ...current, text });
            }
        },
        /** Marks the comment as shown apart from the diff, for good. */
        detach: (path: string) => {
            const current = sessions.get(path);

            if (current !== undefined && !current.detached) {
                publish(path, { ...current, detached: true });
            }
        },
        get: (path: string): NewComment | undefined => sessions.get(path),
        /** Where the file's comment is, as one object that stays the same while the person types. */
        getPlace: (path: string): NewCommentPlace | undefined => places.get(path),
        /** Every session, as one list that changes only when a session opens, closes or moves to another line, not on each keystroke. */
        getAll: (): NewComment[] => all,
        /** Marks that the form which held focus (on `control`) is going, so the one that replaces it takes focus on the same control. */
        keepFocus: (path: string, control: ComposerControl) => {
            if (sessions.has(path)) {
                focusWanted.set(path, control);
            }
        },

        /**
         * Opens a comment on a line of a file's diff, or on the lines from `startLine` to it: the same lines again keep what was typed, other
         * lines take the typed text along, so a click never discards it.
         */
        open: (
            path: string,
            sha: string,
            base: string,
            side: DiffSide,
            line: number,
            lineText: string,
            baseSha?: string,
            range?: { anchor: string; startLine: number | null },
        ): boolean => {
            const current = sessions.get(path);

            if (current?.pending === true) {
                return false;
            }

            const startLine = range?.startLine ?? null;
            // An editor is the open one for this click only while it is on the displayed comparison and not kept apart from the diff.
            const onDisplayed = current !== undefined && !current.detached && current.sha === sha && current.base === base && current.baseSha === baseSha;

            // Text that is not on the displayed diff (kept apart, or from another comparison) is not replaced by a click: it is saved or
            // discarded first. An empty one is just replaced.
            // It answers `false` so the page can say why nothing opened.
            if (current !== undefined && !onDisplayed && current.text.trim() !== "") {
                return false;
            }

            if (onDisplayed && current.side === side && current.line === line && current.startLine === startLine) {
                return true;
            }

            focusWanted.set(path, "textarea");
            lastToken += 1;
            publish(path, {
                anchor: range?.anchor,
                base,
                baseSha,
                detached: false,
                error: null,
                line,
                lineText,
                path,
                pending: false,
                sha,
                side,
                startLine,
                text: onDisplayed ? current.text : "",
                token: lastToken,
            });

            return true;
        },

        /**
         * Saves the text. Refused while a save is under way; a refusal (or a throw, which reads as `fallback`) keeps the text and shows
         * the reason; success ends the session, but only the one that was saved, with the text that was saved.
         */
        submit: async (path: string, save: (text: string) => Promise<string | null>, fallback: string): Promise<void> => {
            const current = sessions.get(path);

            if (current === undefined || current.pending) {
                return;
            }

            const { text, token } = current;

            publish(path, { ...current, error: null, pending: true });

            let failure: string | null;

            try {
                failure = await save(text);
            } catch {
                failure = fallback;
            }

            const now = sessions.get(path);

            if (now?.token !== token) {
                return;
            }

            if (failure === null && now.text === text) {
                focusWanted.delete(path);
                publish(path, undefined);
            } else {
                publish(path, { ...now, error: failure, pending: false });
            }
        },
        /** The base branch each comment this view saved was written against, by comment id. */
        getSavedBases: (): ReadonlyMap<string, { base: string; baseSha: string | undefined }> => savedBases,
        /** Records the base a comment that the host accepted was written against. A refused save leaves nothing behind. */
        recordSaved: (commentId: string | null | undefined, base: string, baseSha?: string) => {
            if (!commentId) {
                return;
            }

            savedBases = new Map(savedBases).set(commentId, { base, baseSha });

            for (const listener of listeners) {
                listener();
            }
        },
        subscribe: (listener: () => void): (() => void) => {
            listeners.add(listener);

            return () => {
                listeners.delete(listener);
            };
        },
        /** The control of the form that mounts now to focus, if it takes focus at all; asking spends the answer. */
        takeFocus: (path: string): ComposerControl | undefined => {
            const control = focusWanted.get(path);

            focusWanted.delete(path);

            return control;
        },
    };
};

export type NewCommentStore = ReturnType<typeof createNewCommentStore>;

/** The new comments of one files list. `null` outside it: a diff then keeps its own. */
export const NewCommentsContext = createContext<NewCommentStore | null>(null);
