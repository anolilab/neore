/**
 * The settings window's close, held while its page saves what the person typed last. Electron-free, so its rules are tested: a close is
 * held once and for a bounded time, a reopened window cancels it, and a quit is never held.
 */

/** Whether a real quit has started. A quit another `before-quit` listener holds (the quit guard, answered "Keep running") is not one. */
export interface QuitWatch {
    onBeforeQuit: (event: { defaultPrevented: boolean }) => void;
    quitting: () => boolean;
}

export const createQuitWatch = (): QuitWatch => {
    let started = false;

    return {
        onBeforeQuit: (event) => {
            if (!event.defaultPrevented) {
                started = true;
            }
        },
        quitting: () => started,
    };
};

export interface CloseHoldOptions {
    /** Asks the page to save, and to answer through `answered`. */
    ask: () => void;
    /** Closes the window for good. */
    close: () => void;
    quitting: () => boolean;
    /** How long to wait for the page. */
    waitMs: number;
}

export interface CloseHold {
    /** The page saved what it had: the window may close. */
    answered: () => void;
    /** Drops a close that is waiting: the window was opened again. */
    cancel: () => void;
    /** The window's `close` event: true when the close must be prevented, because the page is being asked first. */
    onClose: () => boolean;
}

export const createCloseHold = ({ ask, close, quitting, waitMs }: CloseHoldOptions): CloseHold => {
    let allowed = false;
    let pending: { finish: () => void; timer: ReturnType<typeof setTimeout> } | undefined;

    const cancel = (): void => {
        if (pending === undefined) {
            return;
        }

        clearTimeout(pending.timer);
        pending = undefined;
    };

    return {
        answered: () => pending?.finish(),
        cancel,
        onClose: () => {
            if (allowed || quitting()) {
                return false;
            }

            if (pending === undefined) {
                const finish = (): void => {
                    cancel();
                    allowed = true;
                    close();
                };

                pending = { finish, timer: setTimeout(finish, waitMs) };
                ask();
            }

            return true;
        },
    };
};
