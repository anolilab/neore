import { isSnoozed, isSnoozedWithoutEnd } from "@neore/client-runtime";

import type { BranchNode } from "../types";
import { lastActivityAt } from "./elapsed";
import { hasUnseenReply, waitOf } from "./thread-state-rules";

export interface DerivedSections {
    /** Threads waiting for an approval or an answer, most recent activity first. */
    needsYou: BranchNode[];
    /** Everything that stays in the ordinary groups, in input order. */
    rest: BranchNode[];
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

type IdleCandidate = Pick<BranchNode, "awaitingInput" | "inputNeededUntil" | "lastReplyAt" | "lastUserMessageAt" | "scheduled" | "snoozedUntil" | "status">;

/**
 * A finished thread that nothing will resume: its last turn replied and the run is over, nothing waits on the owner,
 * no recurring task or running pull request watch will write to it, and it is not snoozed. Shown as a quiet marker, so nobody sends "continue" to find out.
 * A failed last turn is not idle; the row shows it as failed.
 *
 * Two inputs need care. `lastUserMessageAt` is stamped only for a message after the first, so unset means only the first
 * turn exists; a reply older than the newest person's message means that turn went unanswered (an interrupted run).
 * `scheduled` must be known to be false: the list sets it from `getResumableThreadIds`, so a row built before that answered,
 * or from an answer that was cut short, has none, and an absent flag is not evidence that nothing is scheduled.
 */
export const isIdleThread = (thread: IdleCandidate, now: number): boolean =>
    thread.status === "active" &&
    thread.lastReplyAt !== undefined &&
    (thread.lastUserMessageAt === undefined || thread.lastReplyAt >= thread.lastUserMessageAt) &&
    waitOf(thread, now) === undefined &&
    thread.scheduled === false &&
    !isSnoozed(thread.snoozedUntil, now);

/**
 * Which derived section a thread belongs to, if any. A snooze beats everything (it is the owner's explicit
 * choice), then a pin keeps the thread where it is, then a run in flight, then waiting for the
 * owner, then an unread reply.
 */
const sectionOf = (thread: Candidate, now: number, review: ReviewContext): keyof DerivedSections => {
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

    return isToReview(thread, review) ? "toReview" : "rest";
};

export type ThreadState = "idle" | "needsYou" | "other" | "snoozed" | "working";

/**
 * A thread's single state for the command palette's `#` filters: a snooze wins, then waiting for the owner, then a
 * run in flight, then idle. Pins do not change it, so a pinned running thread is still working.
 */
export const threadStateOf = (thread: IdleCandidate, now: number): ThreadState => {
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
export const partitionDerivedSections = (threads: ReadonlyArray<BranchNode>, now: number, review: ReviewContext): DerivedSections => {
    const sections: DerivedSections = { needsYou: [], rest: [], snoozed: [], toReview: [], working: [] };

    for (const thread of threads) {
        sections[sectionOf(thread, now, review)].push(thread);
    }

    const byActivity = (a: BranchNode, b: BranchNode) => lastActivityAt(b) - lastActivityAt(a);

    sections.needsYou.sort(byActivity);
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
