/**
 * The find bar's behaviour, apart from the page: what a search does when the text changes, when it is asked for the next or
 * previous match, and when the bar closes. The search text lives only in the bar's input; nothing here stores it, sends it to
 * the main process or logs it.
 */

export interface FindOptions {
    caseSensitive: boolean;
    /** The text changed, so the match under the cursor still counts when it still fits. */
    incremental: boolean;
}

/** The terminal's search, as the bar needs it: each find answers whether a match was found and selected. */
export interface FindTarget {
    clear: () => void;
    next: (text: string, options: FindOptions) => boolean;
    previous: (text: string, options: FindOptions) => boolean;
}

export interface FindView {
    clearInput: () => void;
    focusInput: () => void;
    focusTerminal: () => void;
    setOpen: (open: boolean) => void;
    setStatus: (text: string) => void;
}

export const NO_MATCH = "No match";

export const createFindBar = (target: FindTarget, view: FindView) => {
    const state = { caseSensitive: false, open: false };

    const run = (text: string, backwards: boolean, incremental: boolean): void => {
        if (text === "") {
            target.clear();
            view.setStatus("");

            return;
        }

        const options = { caseSensitive: state.caseSensitive, incremental };
        const found = backwards ? target.previous(text, options) : target.next(text, options);

        view.setStatus(found ? "" : NO_MATCH);
    };

    return {
        /** Closes the bar, drops the highlight and the typed text, and hands the keyboard back to the shell. */
        close: (): void => {
            if (!state.open) {
                return;
            }

            state.open = false;
            target.clear();
            view.setStatus("");
            view.clearInput();
            view.setOpen(false);
            view.focusTerminal();
        },
        isOpen: (): boolean => state.open,
        /** Shows the bar and puts the cursor in it; asked again while open it only moves the cursor back. */
        open: (): void => {
            state.open = true;
            view.setOpen(true);
            view.focusInput();
        },
        /** The typed text changed: search again from where the current match starts. */
        retype: (text: string): void => run(text, false, true),
        setCaseSensitive: (caseSensitive: boolean, text: string): void => {
            state.caseSensitive = caseSensitive;
            run(text, false, true);
        },
        /** The next or previous match of `text`, from the current one. */
        step: (text: string, backwards: boolean): void => run(text, backwards, false),
    };
};
