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
/** A word like "the", which the keyboard puts in at once as well, whoever wrote it before. No name that an agent reads is one: those are longer, or have a sign. */
const SHORT_WORD = /^\p{L}{1,4}[!,.:;?]*$/u;
const SPACE = /\s+/u;

const tellingWordsOf = (text: string): string[] => text.split(SPACE).filter((word) => word !== "" && !SHORT_WORD.test(word));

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

/** Whether an edit looks like an undo that brought text back: several words at once, or one of `filled` (the app's), or a part of one. */
const hasBroughtBack = (before: string, after: string, filled: ReadonlySet<string>): boolean => {
    const added = addedBy(before, after);

    if (SEVERAL_WORDS.test(added)) {
        return true;
    }

    // One character at a time is how a person types.
    if (added.length < 2 || filled.size === 0) {
        return false;
    }

    const known = new Set(tellingWordsOf(before));

    return tellingWordsOf(after).some((word) => !known.has(word) && [...filled].some((own) => own.includes(word) || word.includes(own)));
};

export const createDraftStore = (initial = "", from?: DraftFrom): DraftStore => {
    let value = initial;
    let origin = from;
    let box = initial === "" ? typedBox.empty : typedBox.filled();
    // Every word the app ever put in. Kept over a send: an undo reaches behind it.
    const filled = new Set(tellingWordsOf(initial));
    const listeners = new Set<() => void>();
    const write = (next: string) => {
        value = next;

        for (const listener of listeners) {
            listener();
        }
    };

    const markFilled = (text: string) => {
        box = typedBox.filled();

        for (const word of tellingWordsOf(text)) {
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
