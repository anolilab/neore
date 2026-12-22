/**
 * Asks before a real quit (menu, tray, ⌘Q / Ctrl+Q, the last window on a desktop without a tray) would stop work that is running
 * on this computer. Nothing running: the quit goes through untouched. A system shutdown is never held up.
 *
 * Electron's quit cannot wait for an answer, so the first `before-quit` is prevented and `quit` is called again once the person
 * said so. A downloaded update installs on quit, so "Keep running" leaves it waiting for the next one.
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
    /** What would be lost, in words for the dialog; `undefined` when nothing can be, so the quit is not even delayed. */
    running: () => Promise<string[]> | string[] | undefined;
}

export interface QuitGuard {
    /** For `before-quit`: `true` when the quit was held (`preventDefault` was called). */
    holds: (event: { preventDefault: () => void }) => boolean;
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

    const decide = async (running: Promise<string[]> | string[]): Promise<void> => {
        try {
            const work = await running;
            const quit = work.length === 0 || (await options.ask(work));

            // A shutdown that came while the question was open has already quit.
            if (Date.now() < shutdownUntil) {
                return;
            }

            if (quit) {
                quitNow();
            } else {
                options.keepRunning();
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

            if (!asking) {
                const running = options.running();

                if (running === undefined) {
                    return false;
                }

                asking = true;
                decide(running);
            }

            event.preventDefault();

            return true;
        },
        systemShutdown: () => {
            shutdownUntil = Date.now() + SHUTDOWN_WINDOW_MS;

            if (asking) {
                options.quit();
            }
        },
    };
};
