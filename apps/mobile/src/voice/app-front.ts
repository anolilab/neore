import { AppState } from "react-native";

import { subscribeToAppState } from "../chat/use-app-active";

/** Out of sight. "Inactive" (a system sheet, a call's banner) is not: the app goes on running under it. */
export const isInBackground = (): boolean => AppState.currentState === "background";

/** Settles once the app is not in the background, or `signal` aborts. */
export const untilInFront = async (signal: AbortSignal): Promise<void> => {
    if (!isInBackground() || signal.aborted) {
        return;
    }

    const waiting: { unsubscribe?: () => void } = {};

    await new Promise<void>((resolve) => {
        const settle = (): void => {
            if (signal.aborted || !isInBackground()) {
                resolve();
            }
        };

        waiting.unsubscribe = subscribeToAppState(settle);
        signal.addEventListener("abort", settle, { once: true });
    });
    waiting.unsubscribe?.();
};

/** Whether the app was left since: the system may have cut off what was on its way then. */
export const watchLeaving = (): { end: () => boolean } => {
    let wasLeft = isInBackground();
    const unsubscribe = subscribeToAppState(() => {
        wasLeft ||= isInBackground();
    });

    return {
        end: () => {
            unsubscribe();

            return wasLeft;
        },
    };
};
