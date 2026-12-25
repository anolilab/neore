import { phrasesOf } from "@neore/backend/chat/search-phrases";

import { lastActivityAt } from "./lib/elapsed";
import type { BranchNode, GroupType, ThreadGroup } from "./types";

/** Whether `id` is a thread inside a placeholder group, which must not be dragged, reordered or dropped on. */
export const isInPlaceholderGroup = (groups: ThreadGroup[], id: unknown): boolean =>
    groups.some((group) => group.isPlaceholder === true && group.threads.some((thread) => thread.threadId === id));

/** The drop target id of a collection's header: a drop on it files the dragged chat there. */
export const COLLECTION_DROP_PREFIX = "thread-collection-";

export const collectionDropId = (collectionId: string): string => `${COLLECTION_DROP_PREFIX}${collectionId}`;

/** Where a collection's collapsed state is kept, beside the projects' (their ids and these never meet). */
export const collectionCollapseKey = (collectionId: string): string => `collection:${collectionId}`;

/** The key `toggleGroupCollapsed` takes for a group that has its own collapsed state: a project or a collection. */
export const groupCollapseKey = (group: ThreadGroup): string | undefined => (group.collection ? collectionCollapseKey(group.collection.id) : group.projectId);

/**
 * Determines the group type based on the thread group properties.
 */
export const getGroupType = (group: ThreadGroup): GroupType => {
    // Use groupType if available (preferred for i18n compatibility)
    if (group.groupType) {
        return group.groupType;
    }

    // Fallback: check projectId
    if (group.projectId) {
        return "project";
    }

    // Fallback: match against title (for backwards compatibility)
    // Note: This won't work correctly for non-English locales
    switch (group.title) {
        case "Archived": {
            return "archived";
        }
        case "Last 7 days": {
            return "last7days";
        }
        case "Last month": {
            return "lastMonth";
        }
        case "Pinned": {
            return "pinned";
        }
        case "Temporary": {
            return "temporary";
        }
        case "Today": {
            return "today";
        }
        default: {
            return "older";
        }
    }
};

/**
 * Checks if all threads in a group are selected.
 */
export const isGroupFullySelected = (groupThreadIds: string[], selectedThreadIds: Set<string>): boolean =>
    groupThreadIds.length > 0 && groupThreadIds.every((id) => selectedThreadIds.has(id));

/**
 * The selected chats that are pinned, each once, from every group and branch, collapsed ones included: a chat can sit in
 * more than one group, and a selection can name a chat whose group is folded.
 */
export const selectedPinnedThreadIds = (
    groups: ThreadGroup[],
    selectedThreadIds: ReadonlySet<string>,
    // Every pinned chat: a selection outlives a search, so it can name one the groups no longer show.
    allPinnedIds: ReadonlyArray<string> = [],
): string[] => {
    const pinned = new Set<string>(allPinnedIds.filter((id) => selectedThreadIds.has(id)));

    const visit = (node: BranchNode) => {
        if (node.isPinned && selectedThreadIds.has(node.threadId)) {
            pinned.add(node.threadId);
        }

        for (const child of node.children) {
            visit(child);
        }
    };

    for (const group of groups) {
        for (const thread of group.threads) {
            visit(thread);
        }
    }

    return [...pinned];
};

/**
 * A one-line excerpt of `text` centred on the first case-insensitive match of
 * `query`, with ellipses where it was cut. Falls back to the text's start when
 * the query does not appear verbatim (full-text search matches on tokens).
 */
export const buildMatchSnippet = (text: string, query: string, radius: number = 40): string => {
    const flat = text.replaceAll(/\s+/g, " ").trim();
    // A quoted phrase is what matched: the excerpt is around its words, not around the quotation marks.
    const needle = (phrasesOf(query)[0]?.text ?? query.trim()).toLowerCase();
    const at = needle ? flat.toLowerCase().indexOf(needle) : -1;
    const start = at > radius ? at - radius : 0;
    const end = Math.min(flat.length, (at === -1 ? 0 : at + needle.length) + radius + (at === -1 ? radius : 0));

    return `${start > 0 ? "…" : ""}${flat.slice(start, end)}${end < flat.length ? "…" : ""}`;
};

/** The `from` / `to` of the select-by-date control: `YYYY-MM-DD` from a native date input, or `""` when unset. */
export interface ThreadDateRange {
    from: string;
    to: string;
}

const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A `YYYY-MM-DD` value as local midnight. `new Date("YYYY-MM-DD")` is UTC, a day off west of Greenwich. */
const parseLocalDay = (value: string): Date | undefined => {
    const match = ISO_DAY_RE.exec(value);

    return match ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])) : undefined;
};

/**
 * Threads whose last activity (`lastActivityAt`: the latest reply, user message or creation, as the date groups read it) falls on or between
 * the two calendar days, in local time. An unset bound is open, so `to` alone
 * means "before". With neither bound the result is empty: an empty range must
 * never select the whole list. Pinned threads are skipped; they are picked by hand.
 */
export const selectThreadIdsByDate = (
    threads: ReadonlyArray<Pick<BranchNode, "createdAt" | "isPinned" | "lastReplyAt" | "lastUserMessageAt" | "threadId">>,
    range: ThreadDateRange,
): string[] => {
    const from = parseLocalDay(range.from);
    const to = parseLocalDay(range.to);

    if (!from && !to) {
        return [];
    }

    // The `to` day is included whole: the bound is the start of the day after it.
    const toExclusive = to ? new Date(to.getFullYear(), to.getMonth(), to.getDate() + 1).getTime() : undefined;

    return threads
        .filter((thread) => {
            if (thread.isPinned) {
                return false;
            }

            const lastActive = lastActivityAt(thread);

            return (from === undefined || lastActive >= from.getTime()) && (toExclusive === undefined || lastActive < toExclusive);
        })
        .map((thread) => thread.threadId);
};

/** Whether a search listed the thread because it is linked to the pull request or issue the query names. */
export const isLinkedHit = (thread: Pick<BranchNode, "linkedIssue" | "linkedPullRequest">): boolean =>
    thread.linkedPullRequest !== undefined || thread.linkedIssue !== undefined;

/**
 * Whether `id` is in a group that holds a linked search hit. Those hits keep the order the search gave them, and a drop saves
 * the order of its whole group, so it would save their search places too.
 */
const isInLinkedGroup = (groups: ThreadGroup[], id: unknown): boolean =>
    groups.some((group) => group.threads.some((thread) => isLinkedHit(thread)) && group.threads.some((thread) => thread.threadId === id));

/**
 * Whether a drag must be ignored: nothing is reordered or moved while the list is the stored placeholder rather than live data,
 * and nothing is dragged from or onto a stand-in group even then, nor in a search group with linked hits. A chat can
 * still be dragged out of a group that says so (`canDragOut`).
 */
export const isDragBlocked = (groups: ThreadGroup[], isPlaceholderData: boolean, activeId: unknown, overId: unknown): boolean =>
    isPlaceholderData ||
    isInPlaceholderGroup(
        groups.filter((group) => group.canDragOut !== true),
        activeId,
    ) ||
    isInPlaceholderGroup(groups, overId) ||
    isInLinkedGroup(groups, activeId) ||
    isInLinkedGroup(groups, overId);
