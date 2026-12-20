/**
 * The page's side of "this session asked to copy to the clipboard": asked once per shell, with the refused text kept
 * until the user answers. Pure state, so it is tested without a window; the page supplies the element and the write.
 */
export interface CopyPrompt {
    /** The user allowed this shell. Writes the latest refused text once the grant is accepted; a reset meanwhile drops it. */
    allow: (grant: () => Promise<unknown>) => Promise<void>;
    /** A program's copy was just issued, before its answer is known. It is newer than any refused text, so that text is dropped: if this copy is refused too, it becomes the pending one. */
    newer: () => void;
    /** The main process refused a program's copy: keep the text, and ask if this shell has not been asked (or the last ask lapsed). */
    refused: (text: string) => void;
    /** The shell ended or restarted: nothing of it, text or question, outlives it. */
    reset: () => void;
}

interface CopyPromptOptions {
    hide: () => void;
    /** How long an unanswered prompt stays up before it lapses and the next refused copy asks again. */
    lapseMs: number;
    show: () => void;
    write: (text: string) => Promise<unknown>;
}

export const createCopyPrompt = ({ hide, lapseMs, show, write }: CopyPromptOptions): CopyPrompt => {
    let asked = false;
    // Only the latest refused text is kept: the one the user would expect on the clipboard.
    let pending: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Names the shell, so an answer that outlives it is told apart.
    let epoch = 0;

    const close = (): void => {
        clearTimeout(timer);
        hide();
    };

    return {
        allow: async (grant) => {
            const own = epoch;

            close();

            try {
                await grant();
            } catch (error) {
                // The grant was not accepted: the shell can be asked again, unless it is already another one.
                if (own === epoch) {
                    asked = false;
                }

                throw error;
            }

            if (own === epoch && pending !== undefined) {
                const text = pending;

                pending = undefined;
                await write(text);
            }
        },
        newer: () => {
            pending = undefined;
        },
        refused: (text) => {
            pending = text;

            if (asked) {
                return;
            }

            asked = true;
            show();
            clearTimeout(timer);
            timer = setTimeout(() => {
                // Missed, not refused: asking again beats losing every later copy of this shell.
                asked = false;
                pending = undefined;
                hide();
            }, lapseMs);
        },
        reset: () => {
            epoch += 1;
            asked = false;
            pending = undefined;
            close();
        },
    };
};
