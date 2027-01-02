import type { PullRef, QueueEntry } from "./queue";
import { keyOf } from "./queue";

/** What of a list `listedKeysOf` needs to know. */
interface ListRead {
    hasNext: boolean;
    items: ReadonlyArray<{ number: number; repository: string }>;
    status: "failed" | "off" | "ok" | "pending";
}

/** The queue as it stood when the person started, so its places hold while they read and the lists change under them. */
export type VisitOrder = ReadonlyArray<PullRef>;

export const visitOf = (queue: ReadonlyArray<QueueEntry>): VisitOrder =>
    queue.map(({ key, number, repository, title }) => {
        return { key, number, repository, title };
    });

/** The visit with those that the lists brought only after it began, at its end: a place the person has seen does not change. */
export const withLate = (order: VisitOrder, queue: ReadonlyArray<QueueEntry>): VisitOrder => {
    const known = new Set(order.map((entry) => entry.key));

    return [...order, ...visitOf(queue).filter((entry) => !known.has(entry.key))];
};

export interface VisitPlace {
    /** The one after this, or `undefined` at the end. */
    next: PullRef | undefined;
    /** `null` for a pull request the visit did not start with (opened by a link). */
    position: { at: number; of: number } | null;
}

/**
 * Where the open pull request stands. Later ones that the person put back since, or that left the lists (reviewed meanwhile), are passed
 * over. `listed` is every pull request the lists hold now, `undefined` while they are not all read: then none is taken to have left.
 */
export const placeInVisit = ({
    current,
    listed,
    live,
    order,
    skipped,
}: {
    current: { number: number; repository: string };
    listed: ReadonlySet<string> | undefined;
    live: ReadonlyArray<QueueEntry>;
    order: VisitOrder;
    skipped: ReadonlySet<string>;
}): VisitPlace => {
    const key = keyOf(current.repository, current.number);
    const index = order.findIndex((entry) => entry.key === key);
    const usable = (entry: PullRef): boolean => entry.key !== key && !skipped.has(entry.key) && (listed === undefined || listed.has(entry.key));

    if (index === -1) {
        const first = live.find((entry) => usable(entry));

        return { next: first, position: null };
    }

    return { next: order.slice(index + 1).find((entry) => usable(entry)), position: { at: index + 1, of: order.length } };
};

/**
 * Every pull request the lists hold now, or `undefined` unless every list the host offers was read in full: one that failed, is still
 * loading or has more pages would make each pull request it holds look as if it had left.
 */
export const listedKeysOf = (reads: ReadonlyArray<ListRead>): Set<string> | undefined => {
    const offered = reads.filter((read) => read.status !== "off");

    if (offered.some((read) => read.status !== "ok" || read.hasNext)) {
        return undefined;
    }

    return new Set(offered.flatMap((read) => read.items.map((item) => keyOf(item.repository, item.number))));
};
