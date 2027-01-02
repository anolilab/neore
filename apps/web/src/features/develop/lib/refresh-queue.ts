import type { QueryClient } from "@tanstack/react-query";

import { DEVELOP_QUERY_ROOT } from "./use-develop";

/** The reads the review queue is built from: the lists, and the facts that order them. */
const QUEUE_READS = ["inbox", "queue-facts"] as const;

/** A verdict or a merge moves a pull request between the lists: the queue reads them again. */
export const refreshQueue = async (client: QueryClient, userId: string | undefined): Promise<void> => {
    await Promise.all(QUEUE_READS.map(async (kind) => await client.invalidateQueries({ queryKey: [DEVELOP_QUERY_ROOT, userId, kind] })));
};

/**
 * Whether a read the queue shows is older than `maxAgeMs`: the way back to the list reads them again then. Only reads that are on the
 * list count: one switched off (a host with no facts), or left from another host's lists, has no answer to be old.
 */
export const queueIsOlderThan = (client: QueryClient, userId: string | undefined, maxAgeMs: number, now: number): boolean =>
    QUEUE_READS.some((kind) =>
        client
            .getQueryCache()
            .findAll({ queryKey: [DEVELOP_QUERY_ROOT, userId, kind] })
            .some((query) => query.isActive() && now - query.state.dataUpdatedAt > maxAgeMs),
    );
