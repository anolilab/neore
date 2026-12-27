/**
 * When the app looks for a new version. It stays in the tray for weeks, so one look per start is not enough: it looks about
 * every hour, and soon after the computer wakes. It stops once an update is downloaded: that one is installed as the app quits,
 * and another look would download and announce it again. A newer one is found at the next start.
 */
import { guarded } from "./guarded";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
/** The longest pause after failures in a row. */
const MAX_PAUSE_MS = 12 * HOUR_MS;
/** While the computer is offline nothing is asked, only this often whether it still is. */
const OFFLINE_MS = 5 * MINUTE_MS;
/** A computer that just woke has no network yet. */
const WAKE_MS = MINUTE_MS;
/** A computer that wakes often does not look each time. */
const WAKE_GAP_MS = 15 * MINUTE_MS;

/** What is used of `electron-updater`. `checkForUpdates` answers null in a build that does not update itself. */
export interface Updater {
    checkForUpdates: () => Promise<{ downloadPromise?: Promise<unknown> | null } | null>;
    on: (event: "update-downloaded", listener: () => void) => unknown;
}

export interface UpdateWatchOptions {
    /** A look or its download failed. */
    failed: (error: unknown) => void;
    isOnline: () => boolean;
    onWake: (listener: () => void) => void;
    updater: Updater;
}

export const watchForUpdates = ({ failed, isOnline, onWake, updater }: UpdateWatchOptions): void => {
    let dueAt = 0;
    let failures = 0;
    let isLooking = false;
    let isOver = false;
    let lookedAt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const look = guarded(async (): Promise<void> => {
        if (!isOnline()) {
            lookIn(OFFLINE_MS);

            return;
        }

        isLooking = true;
        lookedAt = Date.now();

        try {
            const result = await updater.checkForUpdates();

            isOver ||= result === null;
            // The download runs on after the check.
            await result?.downloadPromise;
            failures = 0;
        } catch (error) {
            failures += 1;
            failed(error);
        }

        isLooking = false;

        if (!isOver) {
            // Up to a tenth more or less, so the apps that started together do not ask together.
            // eslint-disable-next-line sonarjs/pseudo-random -- it only spreads the load
            lookIn(Math.min(HOUR_MS * 2 ** failures, MAX_PAUSE_MS) * (0.9 + Math.random() * 0.2));
        }
    });

    const lookIn = (delay: number): void => {
        dueAt = Date.now() + delay;
        clearTimeout(timer);
        timer = setTimeout(look, delay);
    };

    // Not read off the check's answer: macOS can still refuse an update that was already announced.
    updater.on("update-downloaded", () => {
        isOver = true;
    });
    onWake(() => {
        if (isLooking || isOver) {
            return;
        }

        const isDue = failures === 0 && Date.now() - lookedAt >= WAKE_GAP_MS;

        // Set again either way: a timer can stand still while the computer sleeps.
        lookIn(isDue ? WAKE_MS : Math.max(dueAt - Date.now(), WAKE_MS));
    });

    look();
};
