/**
 * Asks before a real quit (menu, tray, ⌘Q / Ctrl+Q, the last window on a desktop without a tray) would stop work that is running
 * on this computer. Nothing running: the quit goes through untouched. A system shutdown is never held up.
 *
 * Electron's quit cannot wait for an answer, so the first `before-quit` is prevented and `quit` is called again once the person
 * said so. A downloaded update installs on quit, so "Keep running" leaves it waiting for the next one.
 *
 * A signal (SIGTERM, SIGINT, SIGHUP) is a quit nobody will answer: it goes through, with the usual cleanup (`quitOnSignals`).
 */

/** How long after a shutdown notice quits are not questioned: a shutdown another program called off must not silence them for good. */
export const SHUTDOWN_WINDOW_MS = 60_000;

export interface QuitGuardOptions {
    /** Shows the native question; `true` is "quit anyway". */
    ask: (work: string[]) => Promise<boolean>;
    /** The person chose to keep running. */
    keepRunning: () => void;
    log: (message: string) => void;
    quit: () => void;
    /** A quit was asked for again while the question is open: bring it forward. */
    refocus: () => void;
    /** What would be lost, in words for the dialog; `undefined` when nothing can be, so the quit is not even delayed. */
    running: () => Promise<string[]> | string[] | undefined;
}

export interface QuitGuard {
    /** For `before-quit`: `true` when the quit was held (`preventDefault` was called). */
    holds: (event: { preventDefault: () => void }) => boolean;
    /** The process was told to end: quits, without a question and past an open one. */
    signalled: () => void;
    /** The system is shutting down or restarting: no more questions, and an open one no longer stands in the way. */
    systemShutdown: () => void;
}

export const createQuitGuard = (options: QuitGuardOptions): QuitGuard => {
    let asking = false;
    /** Set for the one quit the guard itself starts; a later quit (the first was called off by a page) is judged again. */
    let confirmed = false;
    let shutdownUntil = 0;

    const quitNow = (): void => {
        confirmed = true;
        options.quit();
    };

    /** The person chose to stay: nothing that fails here may turn into a quit. */
    const keepRunning = (): void => {
        try {
            options.keepRunning();
        } catch (error) {
            options.log(`could not come back after "Keep running": ${String(error)}`);
        }
    };

    /** What `running` says, where a check that throws reads as nothing to ask about: the app must stay quittable. */
    const checkRunning = (): Promise<string[]> | string[] | undefined => {
        try {
            return options.running();
        } catch (error) {
            options.log(`could not check for running work before quitting: ${String(error)}`);

            return undefined;
        }
    };

    const decide = async (running: Promise<string[]> | string[]): Promise<void> => {
        try {
            const work = await running;
            const quit = work.length === 0 || (await options.ask(work));

            // A shutdown or signal that came while the question was open has already quit.
            if (Date.now() < shutdownUntil) {
                return;
            }

            if (quit) {
                quitNow();
            } else {
                keepRunning();
            }
        } catch (error) {
            // A question that cannot be asked must not leave an app that cannot be quit.
            options.log(`could not ask before quitting: ${String(error)}`);
            quitNow();
        } finally {
            asking = false;
        }
    };

    return {
        holds: (event) => {
            if (confirmed || Date.now() < shutdownUntil) {
                confirmed = false;

                return false;
            }

            if (asking) {
                try {
                    options.refocus();
                } catch (error) {
                    options.log(`could not bring the quit question forward: ${String(error)}`);
                }
            } else {
                const running = checkRunning();

                if (running === undefined) {
                    return false;
                }

                asking = true;
                void decide(running);
            }

            event.preventDefault();

            return true;
        },
        signalled: () => {
            shutdownUntil = Date.now() + SHUTDOWN_WINDOW_MS;
            options.quit();
        },
        systemShutdown: () => {
            shutdownUntil = Date.now() + SHUTDOWN_WINDOW_MS;

            if (asking) {
                options.quit();
            }
        },
    };
};

export interface QuestionPlace<Win> {
    /** Resolves once the microphone is off. */
    endRecording: () => Promise<void>;
    /** The focused window, if a question may be put on it. */
    focused: Win | undefined;
    /** A dictation is recorded, or its text is being made. */
    isRecording: boolean;
    /** The main window, if it can be seen. */
    main: Win | undefined;
    platform: NodeJS.Platform;
}

/**
 * The window the quit question goes on. On macOS a question without one stops every timer and message of the main process until it is answered
 * (Electron's `runModal`): a recording would go on past its limit, and nothing in its window would work. So it goes on the main window then,
 * or the recording is ended first.
 */
export const quitQuestionParent = async <Win>({ endRecording, focused, isRecording, main, platform }: QuestionPlace<Win>): Promise<Win | undefined> => {
    if (focused !== undefined || platform !== "darwin" || !isRecording) {
        return focused;
    }

    if (main === undefined) {
        await endRecording();
    }

    return main;
};

/**
 * Electron's own handler for these signals serves one of them and restores the default, so after "Keep running" the next one would
 * kill the app with no cleanup. A Node listener replaces it and stays. Register after `ready`: Electron installs its handler during
 * start-up, over an earlier one. Windows has no such signals to take over.
 */
export const quitOnSignals = (
    guard: Pick<QuitGuard, "signalled">,
    target: { on: (signal: NodeJS.Signals, listener: () => void) => unknown },
    platform: NodeJS.Platform,
): void => {
    if (platform === "win32") {
        return;
    }

    for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
        target.on(signal, () => guard.signalled());
    }
};
