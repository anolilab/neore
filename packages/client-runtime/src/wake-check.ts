import type { LunoraClient } from "@lunora/client";
import type { QueryClient } from "@tanstack/react-query";

import { getLiveQueryManager } from "./live-queries";

interface Wakeable {
    wakeConnections?: () => void;
}

/** A second wake this soon after one is the same wake: a sleep and wake in quick succession checks once. */
export const MIN_WAKE_GAP_MS = 5000;

/**
 * Has the live client open each socket that is waiting out its reconnect delay, and drop that delay. The client does this
 * itself on a browser's `online` and `visibilitychange`; a computer that wakes fires neither when the window never hid
 * and the network never dropped. The method is not in the client's public types (upstream: `docs/agents/lunora-upstream.md`);
 * `wake-check.test.ts` fails if an update of the client drops it. A socket that looks open is left to the client's own heartbeat.
 */
export const wakeLiveConnections = (client: LunoraClient): void => {
    (client as unknown as Wakeable).wakeConnections?.();
};

export interface WakeCheckDependencies {
    client: LunoraClient;
    /** Whether a read can reach the network now: offline, the reconnect's own read is the one that runs. */
    isOnline?: () => boolean;
    /** Whether a query holds an open subscription, which a read only answers from its last push. */
    isSubscribed?: (queryHash: string) => boolean;
    queryClient: QueryClient;
}

/**
 * What a page does once when the computer wakes: reopen a socket that waits for its next attempt, and read the open screens'
 * queries that are past their `staleTime` and have no subscription (a subscribed one is made current by the reseed after a
 * reconnect, and a read would only give back its last push). A read already running is kept, not cut and restarted.
 */
export const createWakeCheck = ({
    client,
    isOnline = () => globalThis.navigator?.onLine !== false,
    isSubscribed = (queryHash) => getLiveQueryManager(client)?.isSubscribed(queryHash) === true,
    queryClient,
}: WakeCheckDependencies): (() => void) => {
    let lastAt = -Infinity;

    return () => {
        const now = Date.now();

        if (now - lastAt < MIN_WAKE_GAP_MS) {
            return;
        }

        lastAt = now;
        wakeLiveConnections(client);

        if (isOnline()) {
            void queryClient.refetchQueries({ predicate: (query) => !isSubscribed(query.queryHash), stale: true, type: "active" }, { cancelRefetch: false });
        }
    };
};
