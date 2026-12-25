import { createContext, use, useState } from "react";

/** Text being written in a comment box, and, for a change to a comment, the text it started from. */
export interface KeptText {
    original: string;
    text: string;
}

/**
 * The comment boxes open on a pull request, by what each writes, held above the tabs: a tab that is left unmounts its boxes, and what
 * was typed in them is there when the person comes back. One map per account and pull request, so nobody is shown another's text.
 */
export const KeptTexts = createContext<Map<string, KeptText> | null>(null);

/** One box: closed (`null`) or open with its text. Without a {@link KeptTexts} above it, the box keeps its own state only. */
export const useKeptText = (key: string) => {
    const kept = use(KeptTexts);
    const [box, setBox] = useState<KeptText | null>(() => kept?.get(key) ?? null);

    const write = (next: KeptText | null) => {
        if (next === null) {
            kept?.delete(key);
        } else {
            kept?.set(key, next);
        }

        setBox(next);
    };

    return {
        box,
        change: (text: string) => write({ original: box?.original ?? "", text }),
        close: () => write(null),
        open: (original = "") => write({ original, text: original }),
    };
};
