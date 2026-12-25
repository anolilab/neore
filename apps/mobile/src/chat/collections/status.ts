import type { MemberState } from "@neore/client-runtime";
import { collectionStatusOf } from "@neore/client-runtime";

import { isListed } from "@/chat/thread-removals";
import type { ThreadRow } from "@/offline/types";

/** Whether the chat is snoozed at `now`: it raises nothing and sorts last until its time. */
export const isSnoozedAt = (row: ThreadRow, now: number): boolean => row.snoozedUntil !== undefined && row.snoozedUntil > now;

/** Whether a command left running on the person's computer waits for them at `now`: it does so while the reply runs, too. */
export const isCommandWaiting = (row: ThreadRow, now: number): boolean => !row.isLocked && row.inputNeededUntil !== undefined && row.inputNeededUntil > now;

/**
 * What one chat of a collection shows, from the row as the list holds it. The same order as the web list's own rule: archived and
 * snoozed are `none`, a locked chat is `idle` whatever its stub carries, a run in flight is `working` even when it also asks,
 * unless a command on the person's computer waits for them.
 * Only the chat itself is read: the phone's list loads no descendants, so a running continuation under a root is not counted.
 */
export const memberStateOf = (row: ThreadRow, now: number): MemberState => {
    if (!isListed(row) || isSnoozedAt(row, now)) {
        return "none";
    }

    if (row.isLocked) {
        return "idle";
    }

    if (isCommandWaiting(row, now)) {
        return "needsYou";
    }

    if (row.status === "running") {
        return "working";
    }

    if (row.awaitingInput !== undefined) {
        return "needsYou";
    }

    if (row.status === "error") {
        return "failed";
    }

    // A chat its pull request brought back asks for a look, as a new reply does.
    const isUnseen = row.snoozeWake !== undefined || (row.lastReplyAt !== undefined && row.lastReplyAt > (row.lastViewedAt ?? 0));

    return isUnseen ? "unread" : "idle";
};

export interface CollectionSummary {
    /** Members filed here that sit archived: they leave the section and stay filed. */
    archivedCount: number;
    /** Members the section shows: neither archived nor trashed. */
    shownCount: number;
    /** The most urgent state among the shown members. Absent while the list is a saved copy, which holds no live state. */
    status?: MemberState;
    /** Members that wait for the person's answer. Absent with `status`. */
    waiting?: number;
}

/** The header's numbers for one collection from its member rows. `isLive` is false until a live read has answered. */
export const summarizeCollection = (members: ReadonlyArray<ThreadRow>, now: number, isLive: boolean): CollectionSummary => {
    const shown = members.filter((member) => isListed(member));
    const summary: CollectionSummary = { archivedCount: members.length - shown.length, shownCount: shown.length };

    if (!isLive) {
        return summary;
    }

    const states = shown.map((member) => memberStateOf(member, now));

    return { ...summary, status: collectionStatusOf(states), waiting: states.filter((state) => state === "needsYou").length };
};
