import type { DraftFrom } from "@neore/backend/not-typed-text";
import { useSyncExternalStore } from "react";

/**
 * The composer's text, outside React state. Only the composer subscribes, so a keystroke re-renders the composer and
 * not the chat screen around it (its message list included). The screen reads and writes it on send and on a failed
 * send: `get` is always the composer as the last write left it, not as some render saw it.
 */
export interface DraftStore {
    /** Where the draft came from when the person did not type it (a share, a suggestion); a send names it. It ends with the draft: sent or emptied. */
    draftFrom: () => DraftFrom | undefined;
    /** Puts words the person did not type into an empty composer, marked with where they came from. A composer that holds text keeps it. */
    fill: (text: string, from: DraftFrom) => void;
    get: () => string;

    /**
     * Whether the person typed all of it, which a send to an agent on a computer claims (`typed`). Gone once the app put words in, and back only when
     * a send empties the box: emptied by hand it loses `draftFrom`, and undo brings the words back without it.
     */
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

export const createDraftStore = (initial = "", from?: DraftFrom): DraftStore => {
    let value = initial;
    let origin = from;
    let isTyped = initial === "";
    const listeners = new Set<() => void>();
    const write = (next: string) => {
        value = next;

        for (const listener of listeners) {
            listener();
        }
    };

    return {
        draftFrom: () => origin,
        fill: (text, source) => {
            if (value !== "" || text === "") {
                return;
            }

            origin = source;
            isTyped = false;
            write(text);
        },
        get: () => value,
        isTyped: () => isTyped,
        put: (text) => {
            isTyped = false;
            write(text);
        },
        restart: (text) => {
            origin = undefined;
            isTyped ||= text === "";

            if (text !== value) {
                write(text);
            }
        },
        set: (update) => {
            const next = typeof update === "function" ? update(value) : update;

            if (next === value) {
                return;
            }

            if (next === "") {
                origin = undefined;
            }

            write(next);
        },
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
