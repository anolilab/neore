import { isListed } from "@/chat/thread-removals";
import type { CollectionRow, ThreadRow } from "@/offline/types";

import type { CollectionSummary } from "./status";
import { isSnoozedAt, summarizeCollection } from "./status";

export type ListItem
    = | { collection: CollectionRow; isCollapsed: boolean; key: string; kind: "collection"; summary: CollectionSummary }
        | { count: number; isCollapsed: boolean; key: string; kind: "settled" }
        /** `isMember` is set for a chat drawn inside a section; `isSnoozed` for one whose snooze has not ended. */
        | { isMember: boolean; isSnoozed: boolean; key: string; kind: "thread"; thread: ThreadRow };

/** A snoozed member sits last; the rest by newest activity. There is no manual order and the phone's rows carry no pin. */
const sortMembers = (members: ReadonlyArray<ThreadRow>, now: number): ThreadRow[] =>
    members.toSorted((a, b) => Number(isSnoozedAt(a, now)) - Number(isSnoozedAt(b, now)) || b.updatedAt - a.updatedAt || b.id.localeCompare(a.id));

/**
 * What the list draws: the collections first, pinned ones and then the one with the newest member activity, each followed by its
 * members unless it is collapsed, then the chats that are in none. A chat renders once: a member is cut out of the plain rows, and a
 * chat whose collection is not in `collections` (deleted elsewhere, or not read yet) renders as a plain row. Archived chats are not
 * rows; an archived member only counts in its header. Last come the plain chats that settled, under one header, folded unless
 * `isSettledOpen`; a collection keeps its settled chats.
 */
export const buildListItems = ({
    collapsed,
    collections,
    isSettled = () => false,
    isSettledOpen = false,
    now,
    showStatus,
    threads,
}: {
    collapsed: ReadonlySet<string>;
    collections: ReadonlyArray<CollectionRow>;
    isSettled?: (thread: ThreadRow) => boolean;
    isSettledOpen?: boolean;
    now: number;
    showStatus: boolean;
    threads: ReadonlyArray<ThreadRow>;
}): ListItem[] => {
    const known = new Set(collections.map((collection) => collection.id));
    const membersOf = new Map<string, ThreadRow[]>();
    const plain: ThreadRow[] = [];

    for (const thread of threads) {
        if (thread.collectionId !== undefined && known.has(thread.collectionId)) {
            membersOf.set(thread.collectionId, [...membersOf.get(thread.collectionId) ?? [], thread]);
        } else if (isListed(thread)) {
            plain.push(thread);
        }
    }

    const sections = collections.map((collection) => {
        const members = membersOf.get(collection.id) ?? [];
        const shown = sortMembers(
            members.filter((member) => isListed(member)),
            now,
        );

        return {
            collection,
            newest: Math.max(0, ...shown.map((member) => member.updatedAt)),
            shown,
            summary: summarizeCollection(members, now, showStatus),
        };
    });

    sections.sort((a, b) => {
        if ((a.collection.pinnedAt === undefined) !== (b.collection.pinnedAt === undefined)) {
            return a.collection.pinnedAt === undefined ? 1 : -1;
        }

        return b.newest - a.newest || a.collection.id.localeCompare(b.collection.id);
    });

    const items: ListItem[] = [];

    for (const { collection, shown, summary } of sections) {
        const isCollapsed = collapsed.has(collection.id);

        items.push({ collection, isCollapsed, key: `collection-${collection.id}`, kind: "collection", summary });

        if (!isCollapsed) {
            items.push(...shown.map((thread): ListItem => {
                return { isMember: true, isSnoozed: isSnoozedAt(thread, now), key: thread.id, kind: "thread", thread };
            }));
        }
    }

    const plainItem = (thread: ThreadRow): ListItem => {
        return { isMember: false, isSnoozed: isSnoozedAt(thread, now), key: thread.id, kind: "thread", thread };
    };
    const settled = plain.filter((thread) => isSettled(thread));

    items.push(...plain.filter((thread) => !settled.includes(thread)).map((thread) => plainItem(thread)));

    if (settled.length > 0) {
        items.push({ count: settled.length, isCollapsed: !isSettledOpen, key: "settled", kind: "settled" });

        if (isSettledOpen) {
            items.push(...settled.map((thread) => plainItem(thread)));
        }
    }

    return items;
};

/** The chats the list draws, in order: a member of a folded collection is not one of them. */
export const shownThreadIds = (items: ReadonlyArray<ListItem>): string[] => {
    const ids: string[] = [];

    for (const item of items) {
        if (item.kind === "thread") {
            ids.push(item.thread.id);
        }
    }

    return ids;
};
