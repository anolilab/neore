import type { DraftFrom } from "@neore/backend/not-typed-text";
import { typedBox } from "@neore/backend/not-typed-text";
import { useSyncExternalStore } from "react";

/**
 * The composer's text, outside React state. Only the composer subscribes, so a keystroke re-renders the composer and
 * not the chat screen around it (its message list included). The screen reads and writes it on send and on a failed
 * send: `get` is always the composer as the last write left it, not as some render saw it.
 */
export interface DraftStore {
    /** Where the draft came from when the person did not type it (a share, a suggestion); a send names it. It ends with the draft: sent or emptied. */
    draftFrom: () => DraftFrom | undefined;
    /** The text as the message field reports it: what the person typed, pasted or undid. */
    edit: (text: string) => void;
    /** Puts words the person did not type into an empty composer, marked with where they came from. A composer that holds text keeps it. */
    fill: (text: string, from: DraftFrom) => void;
    get: () => string;

    /** Whether the person typed all of it, which a send to an agent on a computer claims (`typed`). `typedBox` has the rule; `draftFrom` cannot tell it. */
    isTyped: () => boolean;
    /** Puts words back that came from the box once (saved, or not taken by a computer): nothing says any more that they were typed. */
    put: (text: string) => void;
    /** Starts a new draft with `text`, in one write: the message before it was sent, and its mark ends with it. */
    restart: (text: string) => void;
    set: (update: string | ((current: string) => string)) => void;
    subscribe: (listener: () => void) => () => void;
    /** Tells the listeners again, with the text as it is: what keeps the box has to look at it again (words left out of what was kept are in it once more). */
    touch: () => void;
}

const SEVERAL_WORDS = /\S\s+\S/u;
const SPACE = /\s+/u;
const CLOSING_MARKS = /[!,.:;?]{1,3}$/u;
/** A word with no sign in it. The keyboard puts those in at once as well, so one that the app's text held too says little. */
const PLAIN_WORD = /^[\p{L}\p{M}\p{N}'’]+$/u;
/** The longest plain word that is let through: what an agent reads in a plain word is longer (`ultracode`, `docs/agents/acp-key-chats.md`). */
const MAX_PLAIN_LENGTH = 8;

const wordsOf = (text: string): string[] =>
    text
        .split(SPACE)
        .map((word) => word.replace(CLOSING_MARKS, ""))
        .filter(Boolean);

/** What an edit put in at once. */
const addedBy = (before: string, after: string): string => {
    const most = Math.min(before.length, after.length);
    let start = 0;
    let end = 0;

    while (start < most && before[start] === after[start]) {
        start += 1;
    }

    while (end < most - start && before.at(-1 - end) === after.at(-1 - end)) {
        end += 1;
    }

    return after.slice(start, after.length - end).trim();
};

/** Whether an edit looks like an undo that brought text back: several words at once, or one that could be a name out of `filled`, the words the app put in. */
const hasBroughtBack = (before: string, after: string, filled: ReadonlySet<string>): boolean => {
    const added = addedBy(before, after);

    if (SEVERAL_WORDS.test(added)) {
        return true;
    }

    const piece = added.replace(CLOSING_MARKS, "");

    // One character at a time is how a person types.
    if (piece.length < 2 || filled.size === 0) {
        return false;
    }

    const known = new Set(wordsOf(before));
    const named = wordsOf(after).filter((word) => !known.has(word) && !PLAIN_WORD.test(word));

    if (named.length > 0) {
        // The sign can be the person's own, typed before the undo, and the piece only a part of the app's word. Beside the same sign, where the piece begins is not known.
        return [...filled].some((own) => own.includes(piece) || (own.length > 1 && !PLAIN_WORD.test(own) && named.some((word) => word.includes(own))));
    }

    return piece.length > MAX_PLAIN_LENGTH && filled.has(piece);
};

export const createDraftStore = (initial = "", from?: DraftFrom): DraftStore => {
    let value = initial;
    let origin = from;
    let box = initial === "" ? typedBox.empty : typedBox.filled();
    // Every word the app ever put in. Kept over a send: an undo reaches behind it.
    const filled = new Set(wordsOf(initial));
    const listeners = new Set<() => void>();
    const write = (next: string) => {
        value = next;

        for (const listener of listeners) {
            listener();
        }
    };

    const markFilled = (text: string) => {
        box = typedBox.filled();

        for (const word of wordsOf(text)) {
            filled.add(word);
        }
    };

    const set: DraftStore["set"] = (update) => {
        const next = typeof update === "function" ? update(value) : update;

        if (next === value) {
            return;
        }

        if (next === "") {
            origin = undefined;
        }

        write(next);
    };

    return {
        draftFrom: () => origin,
        edit: (text) => {
            // The field does not say that it was an undo. One brings a stretch of text back at once, as a paste does, so a paste counts as one too.
            if (hasBroughtBack(value, text, filled)) {
                box = typedBox.undone(box);
            }

            set(text);
        },
        fill: (text, source) => {
            if (value !== "" || text === "") {
                return;
            }

            origin = source;
            markFilled(text);
            write(text);
        },
        get: () => value,
        isTyped: () => box.isTyped,
        put: (text) => {
            markFilled(text);
            write(text);
        },
        restart: (text) => {
            origin = undefined;
            box = typedBox.sent(box, text === "");

            if (text !== value) {
                write(text);
            }
        },
        set,
        subscribe: (listener) => {
            listeners.add(listener);

            return () => {
                listeners.delete(listener);
            };
        },
        touch: () => write(value),
    };
};

/** The draft's text, for the one component that shows it. */
export const useDraft = (store: DraftStore): string => useSyncExternalStore(store.subscribe, store.get, store.get);
