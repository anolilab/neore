import { typedBox } from "@neore/backend/not-typed-text";
import { useState } from "react";

/** The one writer of the box: every write says who made it. Stable, so an effect may name it. */
interface HostBox {
    /** What the person's own keys, or a paste, made of it. `isUndo`: an undo or a redo did. */
    edit: (next: string, isUndo?: boolean) => void;
    /** Nothing but what the person typed, and commands they picked, is in it: what `isTyped` says, or a little less. */
    isOwn: () => boolean;
    isTyped: () => boolean;
    /** The person picked a command of the agent's, or words of their own came back: not typed, and still theirs. */
    pick: (next: string) => void;
    /** The app changed it: a fix prompt, a chip as text, a message given back or a stored draft that is not known to be the person's. */
    put: (next: string) => void;
    /** The text as the last write left it, also before the render that shows it. */
    read: () => string;
    /** A send took what was in it but `rest`. */
    sent: (rest: string) => void;
}

/**
 * The text of the coding agent's message box, and whether the person typed all of it. A send claims so (`typed`), and only such a prompt may be
 * read by the person's other agents (`typedBox` has the rule).
 */
export const useHostBox = (seed: { isOwn: boolean; isTyped: boolean; text: string }): { box: HostBox; text: string } => {
    const [text, setText] = useState(seed.text);
    const [box] = useState((): HostBox => {
        let origin = seed.text === "" || seed.isTyped ? typedBox.empty : typedBox.filled();
        // The same rule, which a picked command does not end.
        let own = seed.text === "" || seed.isTyped || seed.isOwn ? typedBox.empty : typedBox.filled();
        let current = seed.text;

        const write = (next: string): void => {
            current = next;
            setText(next);
        };

        return {
            edit: (next, isUndo = false) => {
                if (isUndo) {
                    origin = typedBox.undone(origin);
                    own = typedBox.undone(own);
                }

                write(next);
            },
            isOwn: () => own.isTyped,
            isTyped: () => origin.isTyped,
            pick: (next) => {
                origin = typedBox.filled();
                write(next);
            },
            put: (next) => {
                origin = typedBox.filled();
                own = typedBox.filled();
                write(next);
            },
            read: () => current,
            sent: (rest) => {
                origin = typedBox.sent(origin, rest === "");
                own = typedBox.sent(own, rest === "");
                write(rest);
            },
        };
    });

    return { box, text };
};
