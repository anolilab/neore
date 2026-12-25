import { describe, expect, it } from "vitest";

import {
    SNOOZE_NO_END as SERVER_NO_END,
    UNTIL_PULL_REQUEST_CHANGE as SERVER_UNTIL_PULL_REQUEST_CHANGE,
} from "../../../backend/lunora/chat/lib/thread-state-logic";
import {
    customSnoozeUntil,
    isSnoozed,
    isSnoozedWithoutEnd,
    nextSnoozeChoiceAt,
    snoozeColumnsOf,
    snoozeEndOf,
    snoozeUntil,
    UNTIL_PULL_REQUEST_CHANGE,
} from "./snooze";

describe("isSnoozed", () => {
    it("holds only while the wake time is ahead", () => {
        expect(isSnoozed(undefined, 100)).toBe(false);
        expect(isSnoozed(100, 100)).toBe(false);
        expect(isSnoozed(101, 100)).toBe(true);
    });
});

describe("snoozeUntil", () => {
    // 2026-10-28 is a Wednesday.
    const wednesday = new Date(2026, 9, 28, 15, 30);

    it("adds an hour", () => {
        expect(snoozeUntil("hour", wednesday)).toBe(wednesday.getTime() + 3_600_000);
    });

    it("picks tomorrow 09:00 local", () => {
        expect(new Date(snoozeUntil("tomorrow", wednesday))).toEqual(new Date(2026, 9, 29, 9, 0, 0, 0));
    });

    it("picks the coming Monday 09:00 local", () => {
        expect(new Date(snoozeUntil("nextWeek", wednesday))).toEqual(new Date(2026, 10, 2, 9, 0, 0, 0));
    });

    it("moves a Monday to the following Monday, and a Sunday to the next day", () => {
        const monday = new Date(2026, 9, 26, 8, 0);
        const sunday = new Date(2026, 9, 25, 23, 0);

        const afterMonday = new Date(snoozeUntil("nextWeek", monday));
        const afterSunday = new Date(snoozeUntil("nextWeek", sunday));

        expect(afterMonday).toEqual(new Date(2026, 10, 2, 9, 0, 0, 0));
        expect(afterSunday).toEqual(new Date(2026, 9, 26, 9, 0, 0, 0));
    });
});

describe("a snooze with no end", () => {
    it("stays ahead of any clock, and is told apart from a snooze with a time", () => {
        const until = snoozeUntil("untilWoken", new Date(2026, 9, 28)) as number;

        expect(isSnoozed(until, new Date(9999, 0, 1).getTime())).toBe(true);
        // The server accepts exactly its own value as "no end".
        expect(until).toBe(SERVER_NO_END);
        expect(isSnoozedWithoutEnd(until)).toBe(true);
        expect(isSnoozedWithoutEnd(snoozeUntil("nextWeek", new Date(2026, 9, 28)) as number)).toBe(false);
        expect(isSnoozedWithoutEnd(undefined)).toBe(false);
    });
});

describe("a snooze that waits for a pull request", () => {
    it("is hidden until then, and is asked for again as it was, never as the time it holds", () => {
        const now = 1_700_000_000_000;
        const end = snoozeUntil("pullRequestChange", new Date(now));
        const { snoozedUntil, snoozePullRequestSince } = snoozeColumnsOf(end, now);

        expect(end).toBe(SERVER_UNTIL_PULL_REQUEST_CHANGE);
        expect(isSnoozed(snoozedUntil, now)).toBe(true);
        expect(snoozeEndOf({ snoozedUntil, snoozePullRequestSince }, now)).toBe(UNTIL_PULL_REQUEST_CHANGE);
        expect(snoozeEndOf({ snoozedUntil }, now)).toBe(snoozedUntil);
        // The latest it may last has passed, or the chat was woken.
        expect(snoozeEndOf({ snoozedUntil: now, snoozePullRequestSince }, now)).toBeUndefined();
        expect(snoozeEndOf(snoozeColumnsOf(undefined, now), now)).toBeUndefined();
    });
});

describe("customSnoozeUntil", () => {
    const now = new Date(2026, 10, 8, 12, 0).getTime();

    it("reads a local date and time in the future, within a year", () => {
        expect(customSnoozeUntil("2026-11-08T12:01", now)).toBe(new Date(2026, 10, 8, 12, 1).getTime());
        expect(customSnoozeUntil("2027-11-08T12:00", now)).toBe(new Date(2027, 10, 8, 12, 0).getTime());
    });

    it("refuses now, the past, more than the server's 366 days, and an unreadable value", () => {
        expect(customSnoozeUntil("2026-11-08T12:00", now)).toBeUndefined();
        expect(customSnoozeUntil("2026-11-07T09:00", now)).toBeUndefined();
        expect(customSnoozeUntil("2027-11-10T12:00", now)).toBeUndefined();
        expect(customSnoozeUntil("", now)).toBeUndefined();
    });
});

describe("nextSnoozeChoiceAt", () => {
    it("stamps choices made in the same millisecond strictly apart, in the order they were made", () => {
        const first = nextSnoozeChoiceAt(5_000_000);
        const second = nextSnoozeChoiceAt(5_000_000);

        expect(second).toBeGreaterThan(first);
    });
});
