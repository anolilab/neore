import type { MemberState } from "@neore/client-runtime";
import { collectionStatusOf, isSnoozed } from "@neore/client-runtime";

import type { ThreadTagColor } from "@/features/chat/tags/thread-tag-logic";

import { isThreadLocked } from "../thread-lock";
import type { BranchNode, CollectionSummary, ThreadGroup } from "../types";
import { lastActivityAt } from "./elapsed";
import { hasUnreadReply, waitOf } from "./thread-state-rules";

interface StateOptions {
    now: number;
    /** The chat open now: its reply is read as it arrives, so it is never unread. */
    openThreadId: string | undefined;
    /** False while the list is the stored copy: it holds no read state, so any status read from it would be one the chats do not have. */
    showStatus: boolean;
}

const stateOf = (node: BranchNode, { now, openThreadId }: StateOptions): MemberState => {
    if (isThreadLocked(node.lockedAt)) {
        return "idle";
    }

    // Before the run in flight: a command it left running can wait for the person (`waitOf`).
    if (waitOf(node, now) !== undefined) {
        return "needsYou";
    }

    if (node.status === "running") {
        return "working";
    }

    if (node.status === "error") {
        return "failed";
    }

    // A chat its pull request brought back asks for a look, as a new reply does.
    return node.snoozeWake !== undefined || hasUnreadReply(node, { isOpen: node.threadId === openThreadId, isStreaming: false }) ? "unread" : "idle";
};

/**
 * What one collected chat and its loaded descendants show, one state per chat. An archived or snoozed chat is `none` together with
 * everything under it: it has left the active list, so it raises nothing. Empty when `showStatus` is off.
 */
export const memberStatesOf = (root: BranchNode, options: StateOptions): MemberState[] => {
    if (!options.showStatus) {
        return [];
    }

    if (root.status === "archived" || isSnoozed(root.snoozedUntil, options.now)) {
        return ["none"];
    }

    return [stateOf(root, options), ...root.children.flatMap((child) => memberStatesOf(child, options))];
};

interface CollectionRow {
    _id: string;
    color: ThreadTagColor;
    icon?: string;
    pinnedAt?: number;
    tinted?: boolean;
}

/** The header's status and waiting count from the chats the collection shows, and how many of its members sit archived. */
export const collectionSummaryOf = (
    collection: CollectionRow,
    members: ReadonlyArray<BranchNode>,
    archivedCount: number,
    options: StateOptions,
): CollectionSummary => {
    const states = members.flatMap((member) => memberStatesOf(member, options));

    return {
        archivedCount,
        color: collection.color,
        ...(collection.icon !== undefined && { icon: collection.icon }),
        id: collection._id,
        ...(collection.tinted === true && { tinted: true }),
        ...(collection.pinnedAt !== undefined && { pinnedAt: collection.pinnedAt }),
        ...(options.showStatus && {
            status: collectionStatusOf(states),
            waiting: states.filter((state) => state === "needsYou").length,
        }),
    };
};

/** Inside a collection: pinned first, then the newest activity; a snoozed chat sits last. There is no manual order. */
export const sortCollectionMembers = (members: ReadonlyArray<BranchNode>, now: number): BranchNode[] =>
    members.toSorted((a, b) => {
        const aSnoozed = isSnoozed(a.snoozedUntil, now);
        const bSnoozed = isSnoozed(b.snoozedUntil, now);

        if (aSnoozed !== bSnoozed) {
            return aSnoozed ? 1 : -1;
        }

        if (Boolean(a.isPinned) !== Boolean(b.isPinned)) {
            return a.isPinned ? -1 : 1;
        }

        return lastActivityAt(b) - lastActivityAt(a);
    });

interface CollectionNamed extends CollectionRow {
    name: string;
}

/**
 * The collection sections, pinned collections first and then the one with the newest activity, and the members that sit archived (they
 * stay filed, so unarchiving puts them back; the caller lists them in Archived). `collected` holds each collection's chats by id.
 */
export const buildCollectionGroups = (
    rows: ReadonlyArray<CollectionNamed>,
    collected: ReadonlyMap<string, BranchNode[]>,
    options: StateOptions & { isCollapsed: (collectionId: string) => boolean },
): { archived: BranchNode[]; groups: ThreadGroup[] } => {
    const archived: BranchNode[] = [];
    const groups: ThreadGroup[] = [];

    for (const row of rows) {
        const members = collected.get(row._id) ?? [];
        const shown = members.filter((member) => member.status !== "archived");
        const archivedMembers = members.filter((member) => member.status === "archived");

        archived.push(...archivedMembers);
        groups.push({
            collection: collectionSummaryOf(row, shown, archivedMembers.length, options),
            groupType: "threadCollection",
            isCollapsed: options.isCollapsed(row._id),
            threads: sortCollectionMembers(shown, options.now),
            title: row.name,
        });
    }

    const newestIn = (group: ThreadGroup): number => Math.max(0, ...group.threads.map((thread) => lastActivityAt(thread)));

    groups.sort((a, b) => {
        const aPinned = a.collection?.pinnedAt;
        const bPinned = b.collection?.pinnedAt;

        if ((aPinned === undefined) !== (bPinned === undefined)) {
            return aPinned === undefined ? 1 : -1;
        }

        return newestIn(b) - newestIn(a);
    });

    return { archived, groups };
};
