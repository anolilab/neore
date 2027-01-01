import type { DraftFrom } from "@neore/backend/not-typed-text";
import { typedBox } from "@neore/backend/not-typed-text";
import { useState } from "react";

/** The one writer of the box: every write says who made it. Stable, so an effect may name it. */
interface HostBox {
    /** Where the text came from, when it began with words the person did not write. Kept until the box is empty. */
    draftFrom: () => DraftFrom | undefined;
    /** What the person's own keys, or a paste, made of it. `isUndo`: an undo or a redo did. */
    edit: (next: string, isUndo?: boolean) => void;
    isTyped: () => boolean;
    /** The app changed it: a fix prompt, a picked command, a chip as text, a message given back, a stored draft. `from`: the text begins with words of others. */
    put: (next: string, from?: DraftFrom) => void;
    /** The text as the last write left it, also before the render that shows it. */
    read: () => string;
    /** A send took what was in it but `rest`. */
    sent: (rest: string) => void;
}

/**
 * The text of the coding agent's message box, and whether the person typed all of it. A send claims so (`typed`), and only such a prompt may be
 * read by the person's other agents (`typedBox` has the rule).
 */
export const useHostBox = (seed: { draftFrom?: DraftFrom; isTyped: boolean; text: string }): { box: HostBox; text: string } => {
    const [text, setText] = useState(seed.text);
    const [box] = useState((): HostBox => {
        let origin = seed.text === "" || seed.isTyped ? typedBox.empty : typedBox.filled();
        let current = seed.text;
        let mark = seed.draftFrom;
        // An undo can bring the marked text back, also after a send.
        let lastMark = mark;

        const write = (next: string): void => {
            current = next;

            if (next.trim() === "") {
                mark = undefined;
            }

            setText(next);
        };

        return {
            draftFrom: () => mark,
            edit: (next, isUndo = false) => {
                if (isUndo) {
                    mark ??= lastMark;
                    origin = typedBox.undone(origin);
                }

                write(next);
            },
            isTyped: () => origin.isTyped,
            put: (next, from) => {
                origin = typedBox.filled();
                mark ??= from;
                lastMark = mark ?? lastMark;
                write(next);
            },
            read: () => current,
            sent: (rest) => {
                origin = typedBox.sent(origin, rest === "");
                write(rest);
            },
        };
    });

    return { box, text };
};
