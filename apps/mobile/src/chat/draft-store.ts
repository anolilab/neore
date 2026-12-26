import type { DraftFrom } from "@neore/backend/not-typed-text";
import { useSyncExternalStore } from "react";

/**
 * The composer's text, outside React state. Only the composer subscribes, so a keystroke re-renders the composer and
 * not the chat screen around it (its message list included). The screen reads and writes it on send and on a failed
 * send: `get` is always the composer as the last write left it, not as some render saw it.
 */
export interface DraftStore {
    /** Puts `text` before what the composer holds, a paragraph apart. A mark it carries is the whole draft's from then on. */
    addBefore: (text: string, from: DraftFrom | undefined) => void;
    /** Where the draft came from when the person did not type it (a share, a suggestion); a send names it. It ends with the draft: sent or emptied. */
    draftFrom: () => DraftFrom | undefined;
    /** Puts words the person did not type into an empty composer, marked with where they came from. A composer that holds text keeps it. */
    fill: (text: string, from: DraftFrom) => void;
    get: () => string;
    /** Starts a new draft with `text`, in one write: the message before it was sent, and its mark ends with it. */
    restart: (text: string) => void;
    set: (update: string | ((current: string) => string)) => void;
    subscribe: (listener: () => void) => () => void;
}

export const createDraftStore = (initial = "", from?: DraftFrom): DraftStore => {
    let value = initial;
    let origin = from;
    const listeners = new Set<() => void>();
    const write = (next: string) => {
        value = next;

        for (const listener of listeners) {
            listener();
        }
    };

    return {
        addBefore: (text, source) => {
            origin = source ?? origin;
            write([text, value].filter((part) => part !== "").join("\n\n"));
        },
        draftFrom: () => origin,
        fill: (text, source) => {
            if (value !== "" || text === "") {
                return;
            }

            origin = source;
            write(text);
        },
        get: () => value,
        restart: (text) => {
            origin = undefined;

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
    };
};

/** The draft's text, for the one component that shows it. */
export const useDraft = (store: DraftStore): string => useSyncExternalStore(store.subscribe, store.get, store.get);
