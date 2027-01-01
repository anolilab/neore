/** How long returns and network changes are gathered into one read. */
export const SETTLE_MS = 500;

/** The fewest milliseconds between two reads this signal asks for: a person flicking between apps reads once, not each time. */
export const MIN_GAP_MS = 5000;

export interface ReturnSignalDependencies {
    appState: {
        current: () => string | null | undefined;
        /** Calls `listener` on every change of the app's state; the returned function removes it. */
        subscribe: (listener: () => void) => () => void;
    };
    isSignedIn: () => boolean;
    /** Asks the open screens to read once more. */
    raise: () => void;
    /** Whether a read is worth asking for now: while offline the reconnect's own read is the one that runs. */
    shouldRead: () => boolean;
    /** Has the live connection check itself. */
    wake: () => void;
}

export interface ReturnSignal {
    /** The device reported a network it can use. */
    networkChanged: () => void;
    stop: () => void;
}

/**
 * Raises one read when the app comes back to the front from the background, or when the network changes while it is in front.
 * A socket that died out of sight is asked to reconnect at once; the read waits a moment so a burst of events is one read.
 * Nothing is scheduled while the app is in the background: the return asks again.
 */
export const createReturnSignal = (dependencies: ReturnSignalDependencies): ReturnSignal => {
    let isStopped = false;
    let wasInBackground = dependencies.appState.current() === "background";
    let lastReadAt = -Infinity;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const clearTimer = () => {
        clearTimeout(timer);
        timer = undefined;
    };
    const read = () => {
        timer = undefined;

        if (wasInBackground || !dependencies.isSignedIn() || !dependencies.shouldRead()) {
            return;
        }

        lastReadAt = Date.now();
        dependencies.raise();
    };
    const request = () => {
        if (isStopped || !dependencies.isSignedIn()) {
            return;
        }

        dependencies.wake();

        // Offline, the reconnect's own read is the one that runs: a second one here would double it.
        if (!dependencies.shouldRead()) {
            return;
        }

        timer ??= setTimeout(read, Math.max(SETTLE_MS, lastReadAt + MIN_GAP_MS - Date.now()));
    };

    const unsubscribe = dependencies.appState.subscribe(() => {
        const state = dependencies.appState.current();

        if (state === "background") {
            wasInBackground = true;
            clearTimer();
        } else if (state === "active" && wasInBackground) {
            wasInBackground = false;
            request();
        }
    });

    return {
        networkChanged: () => {
            if (!wasInBackground) {
                request();
            }
        },
        stop: () => {
            isStopped = true;
            clearTimer();
            unsubscribe();
        },
    };
};

interface NetworkReport {
    isConnected?: boolean;
    type?: unknown;
}

/**
 * Tells a change of network from a repeat: the system reports the current network when the listener starts and again whenever
 * its capabilities move (signal strength included). The first report only seeds what later ones are compared with.
 */
export const createNetworkChangeFilter = () => {
    let last: string | undefined;
    const keyOf = (state: NetworkReport): string => `${String(state.isConnected)}:${String(state.type)}`;

    return {
        changed: (state: NetworkReport): boolean => {
            const key = keyOf(state);
            const isChange = last !== undefined && last !== key;

            last = key;

            return isChange;
        },
        seed: (state: NetworkReport): void => {
            last ??= keyOf(state);
        },
    };
};
