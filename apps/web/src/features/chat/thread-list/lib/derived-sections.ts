import type { IdleThreadState, SettleDays } from "@neore/client-runtime";
import { isIdleThread, isSnoozed, isSnoozedWithoutEnd, settlesAt } from "@neore/client-runtime";

import type { BranchNode } from "../types";
import { lastActivityAt } from "./elapsed";
import { hasUnseenReply, waitOf } from "./thread-state-rules";

export interface DerivedSections {
    /** Threads waiting for an approval or an answer, most recent activity first. */
    needsYou: BranchNode[];
    /** Everything that stays in the ordinary groups, in input order. */
    rest: BranchNode[];
    /** Threads idle for the chosen number of days, most recent activity first. Empty while the setting is off. */
    settled: BranchNode[];
    /** Threads still snoozed, waking soonest first. */
    snoozed: BranchNode[];
    /** Finished threads whose reply the owner has not opened yet, most recent activity first. */
    toReview: BranchNode[];
    /** Threads with a run in flight, most recent activity first. */
    working: BranchNode[];
}

type Candidate = Pick<BranchNode, "awaitingInput" | "inputNeededUntil" | "isPinned" | "lastReplyAt" | "lastViewedAt" | "snoozedUntil" | "status" | "threadId">;

/** What decides To review besides the thread itself. */
export interface ReviewContext {
    /** When the open chat's reply came, if that reply was unread as the chat was opened: the chat keeps its place until the person leaves it. */
    heldReplyAt?: number;
    /** The chat open now. A reply that arrives while it is open is read as it arrives, so it never asks for a review. */
    openThreadId?: string;
    /** Replies older than this stay in their date section with their unread dot, so an old backlog never fills the top of the list. */
    since: number;
}

/** A finished chat with a recent reply its owner has not opened. */
export const isToReview = (thread: Candidate, { heldReplyAt, openThreadId, since }: ReviewContext): boolean =>
    thread.lastReplyAt !== undefined &&
    thread.lastReplyAt >= since &&
    (thread.threadId === openThreadId ? thread.lastReplyAt === heldReplyAt : hasUnseenReply(thread));

/**
 * When a root chat moves to Settled, or undefined when it does not: once it settled itself (`settlesAt`) and every branch and side chat
 * under it did, since the group would hide them too. An archived one under it holds nothing back.
 */
const rootSettlesAt = (thread: BranchNode, settleDays: SettleDays | undefined, now: number): number | undefined => {
    let latest = settlesAt(thread, settleDays, now);

    for (const child of thread.children) {
        if (latest === undefined) {
            return undefined;
        }

        if (child.status !== "archived") {
            const below = rootSettlesAt(child, settleDays, now);

            latest = below === undefined ? undefined : Math.max(latest, below);
        }
    }

    return latest;
};

/**
 * Which derived section a thread belongs to, if any. A snooze beats everything (it is the owner's explicit
 * choice), then a pin keeps the thread where it is, then a run in flight, then waiting for the
 * owner, then an unread reply. Only what is left can have settled.
 */
const sectionOf = (thread: BranchNode, now: number, review: ReviewContext, settleDays: SettleDays | undefined): keyof DerivedSections => {
    if (isSnoozed(thread.snoozedUntil, now)) {
        return "snoozed";
    }

    if (thread.isPinned) {
        return "rest";
    }

    // A run in flight shows as streaming on its row, so it belongs under Working, unless a command it left running waits for the owner.
    if (waitOf(thread, now) !== undefined) {
        return "needsYou";
    }

    if (thread.status === "running") {
        return "working";
    }

    if (isToReview(thread, review)) {
        return "toReview";
    }

    const settledAt = rootSettlesAt(thread, settleDays, now);

    return settledAt !== undefined && settledAt <= now ? "settled" : "rest";
};

export type ThreadState = "idle" | "needsYou" | "other" | "snoozed" | "working";

/**
 * A thread's single state for the command palette's `#` filters: a snooze wins, then waiting for the owner, then a
 * run in flight, then idle. Pins do not change it, so a pinned running thread is still working.
 */
export const threadStateOf = (thread: IdleThreadState, now: number): ThreadState => {
    // Archived threads leave every active section, whatever their run or snooze fields still say, so they carry no state tag.
    if (thread.status === "archived") {
        return "other";
    }

    if (isSnoozed(thread.snoozedUntil, now)) {
        return "snoozed";
    }

    if (waitOf(thread, now) !== undefined) {
        return "needsYou";
    }

    if (thread.status === "running") {
        return "working";
    }

    return isIdleThread(thread, now) ? "idle" : "other";
};

/** Splits root threads into the derived sections shown above and below the ordinary groups. Archived threads must be filtered out first. */
export const partitionDerivedSections = (threads: ReadonlyArray<BranchNode>, now: number, review: ReviewContext, settleDays?: SettleDays): DerivedSections => {
    const sections: DerivedSections = { needsYou: [], rest: [], settled: [], snoozed: [], toReview: [], working: [] };

    for (const thread of threads) {
        sections[sectionOf(thread, now, review, settleDays)].push(thread);
    }

    const byActivity = (a: BranchNode, b: BranchNode) => lastActivityAt(b) - lastActivityAt(a);

    sections.needsYou.sort(byActivity);
    sections.settled.sort(byActivity);
    sections.toReview.sort(byActivity);
    sections.working.sort(byActivity);
    sections.snoozed.sort((a, b) => (a.snoozedUntil ?? 0) - (b.snoozedUntil ?? 0));

    return sections;
};

/** The next moment a snooze in `threads` ends, or a wait for a background command runs out; undefined when neither is pending. A snooze with no end needs no timer. */
export const nextSnoozeWake = (threads: ReadonlyArray<Pick<BranchNode, "inputNeededUntil" | "snoozedUntil">>, now: number): number | undefined => {
    let earliest: number | undefined;

    for (const thread of threads) {
        if (
            isSnoozed(thread.snoozedUntil, now) &&
            !isSnoozedWithoutEnd(thread.snoozedUntil) &&
            (earliest === undefined || (thread.snoozedUntil ?? 0) < earliest)
        ) {
            earliest = thread.snoozedUntil;
        }

        const { inputNeededUntil } = thread;

        if (inputNeededUntil !== undefined && inputNeededUntil > now && (earliest === undefined || inputNeededUntil < earliest)) {
            earliest = inputNeededUntil;
        }
    }

    return earliest;
};

/** The next moment a chat in `threads` settles, or undefined when none will. */
export const nextSettle = (threads: ReadonlyArray<BranchNode>, now: number, settleDays: SettleDays | undefined): number | undefined => {
    let earliest: number | undefined;

    for (const thread of threads) {
        const at = rootSettlesAt(thread, settleDays, now);

        if (at !== undefined && at > now && (earliest === undefined || at < earliest)) {
            earliest = at;
        }
    }

    return earliest;
};
