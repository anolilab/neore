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

/** Whether an edit put more than one word in at once. */
const hasAddedSeveralWords = (before: string, after: string): boolean => {
    const most = Math.min(before.length, after.length);
    let start = 0;
    let end = 0;

    while (start < most && before[start] === after[start]) {
        start += 1;
    }

    while (end < most - start && before.at(-1 - end) === after.at(-1 - end)) {
        end += 1;
    }

    return SEVERAL_WORDS.test(after.slice(start, after.length - end));
};

export const createDraftStore = (initial = "", from?: DraftFrom): DraftStore => {
    let value = initial;
    let origin = from;
    let box = initial === "" ? typedBox.empty : typedBox.filled();
    const listeners = new Set<() => void>();
    const write = (next: string) => {
        value = next;

        for (const listener of listeners) {
            listener();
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
            if (hasAddedSeveralWords(value, text)) {
                box = typedBox.undone(box);
            }

            set(text);
        },
        fill: (text, source) => {
            if (value !== "" || text === "") {
                return;
            }

            origin = source;
            box = typedBox.filled();
            write(text);
        },
        get: () => value,
        isTyped: () => box.isTyped,
        put: (text) => {
            box = typedBox.filled();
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
