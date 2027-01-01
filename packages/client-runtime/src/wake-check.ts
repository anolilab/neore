import type { LunoraClient } from "@lunora/client";
import type { QueryClient } from "@tanstack/react-query";

import { getLiveQueryManager } from "./live-queries";

/** A second wake this soon after one is the same wake: a sleep and wake in quick succession checks once. */
export const MIN_WAKE_GAP_MS = 5000;

export interface WakeCheckDependencies {
    client: LunoraClient;
    /** Whether a read can reach the network now: offline, the reconnect's own read is the one that runs. */
    isOnline?: () => boolean;
    /** Whether a query holds an open subscription, which a read only answers from its last push. */
    isSubscribed?: (queryHash: string) => boolean;
    queryClient: QueryClient;
}

/**
 * What a page does once when the computer wakes: have the client check its sockets (`client.wake()`), and read the open
 * screens' queries that are past their `staleTime` and have no subscription (a subscribed one is made current by the reseed
 * after a reconnect, and a read would only give back its last push). A read already running is kept, not cut and restarted.
 * The reads are HTTP calls, so they do not wait for a socket the client is still probing.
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
        client.wake();

        if (isOnline()) {
            void queryClient.refetchQueries({ predicate: (query) => !isSubscribed(query.queryHash), stale: true, type: "active" }, { cancelRefetch: false });
        }
    };
};
