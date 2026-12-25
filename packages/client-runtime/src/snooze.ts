/**
 * `untilWoken` has no end: the chat stays hidden until its owner wakes it, or it needs them (a question, an approval, a failed run).
 * `pullRequestChange` ends when an open pull request linked to the chat changes, and is offered only to a chat that has one.
 */
export type SnoozeChoice = "hour" | "nextWeek" | "pullRequestChange" | "tomorrow" | "untilWoken";

/** Sent in place of a time (`UNTIL_PULL_REQUEST_CHANGE` in `backend/lunora/chat/lib/thread-state-logic.ts`). */
export const UNTIL_PULL_REQUEST_CHANGE = "pullRequestChange";

/** What a snooze waits for: a time ({@link SNOOZE_NO_END} for none), or a change of the chat's pull request. */
export type SnoozeEnd = number | typeof UNTIL_PULL_REQUEST_CHANGE;

/** A chat's stored snooze. A pull request's one holds a time too, the latest it may last: it is never shown as the date it ends. */
export interface SnoozeColumns {
    snoozedUntil?: number;
    snoozePullRequestSince?: number;
}

/** Why a chat that waited for its pull request came back. A locked chat's says neither which one nor where. */
export interface SnoozeWake {
    at: number;
    number?: number;
    reason:
        | "checks_failed"
        | "checks_passed"
        | "closed"
        | "comment"
        | "commit"
        | "conflict"
        | "merged"
        | "review"
        /** Its pull request can no longer be read: the access is gone, or the repository is. */
        | "unreadable"
        /** Something changed before the first look at it, which could not say what. */
        | "updated";
    repository?: string;
}

/**
 * The stored time (`threads.snoozedUntil`) of a snooze with no end: the last time a `Date` can hold, so every "is it still ahead"
 * check and every older client keep the chat hidden. It is never shown as a date (`isSnoozedWithoutEnd`). Mirrors the server's
 * `SNOOZE_NO_END` (`backend/lunora/chat/lib/thread-state-logic.ts`).
 */
export const SNOOZE_NO_END = 8_640_000_000_000_000;

const HOUR_MS = 60 * 60 * 1000;
/** The farthest a snooze may end, from now. Mirrors the server's limit (`backend/lunora/chat/lib/thread-state-logic.ts`). */
const SNOOZE_MAX_MS = 366 * 24 * HOUR_MS;
const MORNING_HOUR = 9;
const MONDAY = 1;

/** Whether a snooze ends in the future, or has no end. */
export const isSnoozed = (snoozedUntil: number | undefined, now: number): boolean => snoozedUntil !== undefined && snoozedUntil > now;

/** Whether a snooze has no end, so a time must not be printed for it. */
export const isSnoozedWithoutEnd = (snoozedUntil: number | undefined): boolean => snoozedUntil === SNOOZE_NO_END;

const morningAfter = (now: Date, daysAhead: number): number => {
    const target = new Date(now);

    target.setDate(target.getDate() + daysAhead);
    target.setHours(MORNING_HOUR, 0, 0, 0);

    return target.getTime();
};

/** Whether a snoozed chat waits for its pull request. */
export const waitsForPullRequest = (snooze: SnoozeColumns, now: number): boolean =>
    snooze.snoozePullRequestSince !== undefined && isSnoozed(snooze.snoozedUntil, now);

/** What the chat's snooze waits for as it stands, or `undefined` when it is not snoozed: what an undo asks for again. */
export const snoozeEndOf = (snooze: SnoozeColumns, now: number): SnoozeEnd | undefined => {
    if (waitsForPullRequest(snooze, now)) {
        return UNTIL_PULL_REQUEST_CHANGE;
    }

    return isSnoozed(snooze.snoozedUntil, now) ? snooze.snoozedUntil : undefined;
};

/** The columns a snooze chosen now leaves, for a list that shows it before the server's answer. `undefined` wakes the chat. */
export const snoozeColumnsOf = (
    end: SnoozeEnd | undefined,
    now: number,
): { snoozedUntil: number | undefined; snoozePullRequestSince: number | undefined } =>
    end === UNTIL_PULL_REQUEST_CHANGE
        ? { snoozedUntil: now + SNOOZE_MAX_MS, snoozePullRequestSince: now }
        : { snoozedUntil: end, snoozePullRequestSince: undefined };

/** When a snooze choice ends, in the caller's local time: an hour on, tomorrow 09:00, the next Monday 09:00, never, or no time at all. */
export const snoozeUntil = (choice: SnoozeChoice, now: Date): SnoozeEnd => {
    if (choice === UNTIL_PULL_REQUEST_CHANGE) {
        return UNTIL_PULL_REQUEST_CHANGE;
    }

    if (choice === "hour") {
        return now.getTime() + HOUR_MS;
    }

    if (choice === "tomorrow") {
        return morningAfter(now, 1);
    }

    if (choice === "untilWoken") {
        return SNOOZE_NO_END;
    }

    return morningAfter(now, (MONDAY + 7 - now.getDay()) % 7 || 7);
};

const LOCAL_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/u;

/**
 * When a custom snooze ends, from a `datetime-local` value (local wall-clock time, `YYYY-MM-DDTHH:mm`), or `undefined` when the
 * value is unreadable, not in the future, or more than the server's year away. A time a daylight-saving change skips resolves
 * as the `Date` constructor does, to the hour after.
 */
export const customSnoozeUntil = (localValue: string, now: number): number | undefined => {
    const match = LOCAL_DATE_TIME.exec(localValue);

    if (!match) {
        return undefined;
    }

    const [year, month, day, hour, minute] = match.slice(1).map(Number) as [number, number, number, number, number];
    const until = new Date(year, month - 1, day, hour, minute).getTime();

    return until > now && until <= now + SNOOZE_MAX_MS ? until : undefined;
};

/** This client's last choice stamp. */
const choiceClock = { last: 0 };

/**
 * The ordering stamp of a snooze choice made now: the clock, but always after this client's previous stamp. Two choices in the same
 * millisecond keep the order they were made in, whatever order their writes reach the server (`setThreadSnooze` drops the older).
 */
export const nextSnoozeChoiceAt = (now: number): number => {
    choiceClock.last = Math.max(now, choiceClock.last + 1);

    return choiceClock.last;
};
