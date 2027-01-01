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
/** What makes a word a name to an agent (`docs/agents/acp-key-chats.md`). */
const NAME_SIGN = /[$/@]/u;
/** A short word with no sign. The keyboard puts those in at once as well, and what an agent reads in a plain word is longer (`ultracode`). */
const SHORT_PLAIN_TEXT = /^[\p{L}\p{M}\p{N}]{1,8}$/u;
/** From how many characters on a piece without a sign is taken for a part of a name. */
const MIN_PIECE_LENGTH = 4;
/** A sign and two characters: who typed those is completing a name of their own. */
const MIN_TYPED_NAME_LENGTH = 3;

const wordsOf = (text: string): string[] => text.split(SPACE).filter(Boolean);

/** What the app put in a box, which an undo can bring back, also after a send. */
interface Filled {
    /** Whole texts: as they were put in, and as they left the box. */
    texts: Set<string>;
    words: Set<string>;
}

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

/** Whether an edit looks like an undo that brought text back: several words at once, a whole text the box held with the app's words, or a name out of those. */
const hasBroughtBack = (before: string, after: string, filled: Filled): boolean => {
    const added = addedBy(before, after);

    if (SEVERAL_WORDS.test(added)) {
        return true;
    }

    const isSigned = NAME_SIGN.test(added);

    // One character at a time is how a person types. A sign that makes one of the app's names whole again is the exception.
    if (!isSigned && added.length < 2) {
        return false;
    }

    const known = wordsOf(before);
    const words = wordsOf(after);
    const knownSet = new Set(known);
    const wordSet = new Set(words);
    const changed = words.filter((word) => !knownSet.has(word));
    const replaced = known.filter((word) => !wordSet.has(word));

    if (added.length < 2) {
        return changed.some((word) => word.length > 1 && word.startsWith(added) && filled.words.has(word));
    }

    if ([added, after.trim()].some((text) => filled.texts.has(text) && !SHORT_PLAIN_TEXT.test(text))) {
        return true;
    }

    const names = [...filled.words].filter((word) => word.length > 1 && NAME_SIGN.test(word));
    const isTellingPiece = isSigned || added.length >= MIN_PIECE_LENGTH;

    return changed.some((word) => {
        const isCompleted = replaced.some((start) => start.length >= MIN_TYPED_NAME_LENGTH && NAME_SIGN.test(start) && word.startsWith(start));

        // Beside a sign the person typed, where the added piece begins is not known, so the whole word is looked at too.
        return NAME_SIGN.test(word) && !isCompleted && names.some((name) => word.includes(name) || (isTellingPiece && name.includes(added)));
    });
};

export const createDraftStore = (initial = "", from?: DraftFrom): DraftStore => {
    let value = initial;
    let origin = from;
    let box = initial === "" ? typedBox.empty : typedBox.filled();
    const filled: Filled = { texts: new Set([initial.trim()]), words: new Set(wordsOf(initial)) };
    const listeners = new Set<() => void>();
    const write = (next: string) => {
        value = next;

        for (const listener of listeners) {
            listener();
        }
    };

    const markFilled = (text: string) => {
        box = typedBox.filled();
        filled.texts.add(text.trim());

        for (const word of wordsOf(text)) {
            filled.words.add(word);
        }
    };

    /** The text leaves the box. With words of the app's in it, it is one to know again, whatever the person made of them. */
    const markLeft = () => {
        if (!box.isTyped) {
            filled.texts.add(value.trim());
        }
    };

    const set: DraftStore["set"] = (update) => {
        const next = typeof update === "function" ? update(value) : update;

        if (next === value) {
            return;
        }

        if (next === "") {
            markLeft();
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
            markLeft();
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
