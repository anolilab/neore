import { useState } from "react";

/** The one writer of the box: every write says who made it. Stable, so an effect may name it. */
interface HostBox {
    /** What the person's own keys, or a paste, made of it. `isUndo`: an undo or a redo did. */
    edit: (next: string, isUndo?: boolean) => void;
    isTyped: () => boolean;
    /** The app changed it: a fix prompt, a picked command, a chip as text, a message given back, a stored draft. */
    put: (next: string) => void;
    /** The text as the last write left it, also before the render that shows it. */
    read: () => string;
    /** A send took what was in it but `rest`. */
    sent: (rest: string) => void;
}

/**
 * The text of the coding agent's message box, and whether the person typed all of it. A send claims so (`typed`), and only such a prompt may be
 * read by the person's other agents.
 *
 * Once the app put text in, the claim is gone until a send empties the box. Emptying it by hand does not bring it back: undo does that to the text. For
 * the same reason an undo ends the claim in a box that ever held the app's text, also after a send.
 */
export const useHostBox = (seed: { isTyped: boolean; text: string }): { box: HostBox; text: string } => {
    const [text, setText] = useState(seed.text);
    const [box] = useState((): HostBox => {
        let isTyped = seed.text === "" || seed.isTyped;
        let wasFilled = !isTyped;
        let current = seed.text;

        const write = (next: string): void => {
            current = next;
            setText(next);
        };

        return {
            edit: (next, isUndo = false) => {
                isTyped &&= !(isUndo && wasFilled);
                write(next);
            },
            isTyped: () => isTyped,
            put: (next) => {
                isTyped = false;
                wasFilled = true;
                write(next);
            },
            read: () => current,
            sent: (rest) => {
                isTyped ||= rest === "";
                write(rest);
            },
        };
    });

    return { box, text };
};
