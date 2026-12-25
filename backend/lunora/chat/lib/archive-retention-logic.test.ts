import { describe, expect, it } from "vitest";

import type { RetentionSetting, RetentionThread } from "./archive-retention-logic";
import {
    isRetentionDue,
    noticeState,
    RETENTION_NOTICE_LAPSE_MS,
    RETENTION_NOTICE_MS,
    RETENTION_OFF,
    RETENTION_UNREADABLE,
    retentionSettingOf,
    retentionWindowOf,
} from "./archive-retention-logic";

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1000 * DAY;

const days = (value: 30 | 90 | 365, since = 0): RetentionSetting => {
    return { days: value, kind: "days", since };
};

/** Archived a hundred days ago and not touched since. */
const archived = (extra: Partial<RetentionThread> = {}): RetentionThread => {
    return { archivedAt: NOW - 100 * DAY, status: "archived", updatedAt: NOW - 100 * DAY, ...extra };
};

describe("retentionSettingOf", () => {
    it.each([undefined, null, 0])("reads %s as off", (value) => {
        expect(retentionSettingOf(value, 5)).toStrictEqual(RETENTION_OFF);
    });

    it.each([1, 7, 29, 31, 60, 366, -30, 30.5, NaN, Infinity, "30", true, {}, [30]])("reads %s, which is no window, as unreadable", (value) => {
        expect(retentionSettingOf(value, 5)).toStrictEqual(RETENTION_UNREADABLE);
    });

    it("reads a window without the time it was set as unreadable", () => {
        expect(retentionSettingOf(30, undefined)).toStrictEqual(RETENTION_UNREADABLE);
        expect(retentionSettingOf(30, NaN)).toStrictEqual(RETENTION_UNREADABLE);
        expect(retentionSettingOf(30, 5)).toStrictEqual(days(30, 5));
    });
});

describe("retentionWindowOf", () => {
    it("gives no window when nobody chose one, or when either side cannot be read", () => {
        expect(retentionWindowOf(RETENTION_OFF, RETENTION_OFF)).toBeUndefined();
        expect(retentionWindowOf(RETENTION_UNREADABLE, days(30))).toBeUndefined();
        expect(retentionWindowOf(days(30), RETENTION_UNREADABLE)).toBeUndefined();
        expect(retentionWindowOf(RETENTION_OFF, RETENTION_UNREADABLE)).toBeUndefined();
    });

    it("takes the shorter window with the time THAT one was set, and the later time when they are the same", () => {
        expect(retentionWindowOf(days(90, 1), days(30, 9))).toStrictEqual({ days: 30, since: 9 });
        expect(retentionWindowOf(days(30, 1), days(90, 9))).toStrictEqual({ days: 30, since: 1 });
        expect(retentionWindowOf(days(30, 1), days(30, 9))).toStrictEqual({ days: 30, since: 9 });
        expect(retentionWindowOf(days(365, 4), RETENTION_OFF)).toStrictEqual({ days: 365, since: 4 });
        expect(retentionWindowOf(RETENTION_OFF, days(90, 4))).toStrictEqual({ days: 90, since: 4 });
    });
});

describe("isRetentionDue", () => {
    const window = { days: 90, since: 0 } as const;

    it("is due once the whole window has passed, and never without a window", () => {
        expect(isRetentionDue(archived(), window, NOW)).toBe(true);
        expect(isRetentionDue(archived({ archivedAt: NOW - 90 * DAY, updatedAt: NOW - 90 * DAY }), window, NOW)).toBe(true);
        expect(isRetentionDue(archived({ archivedAt: NOW - 90 * DAY + 1, updatedAt: NOW - 90 * DAY }), window, NOW)).toBe(false);
        expect(isRetentionDue(archived(), undefined, NOW)).toBe(false);
    });

    it.each<[string, Partial<RetentionThread>]>([
        ["unarchived", { status: "active" }],
        ["running", { status: "running" }],
        ["in the trash", { deleted: true }],
        ["temporary", { isTemporary: true }],
        ["being deleted", { deletingAt: 1 }],
        ["pinned", { pinnedAt: 1 }],
        ["waiting for an approval", { awaitingInput: "approval" }],
        ["touched since", { updatedAt: NOW - DAY }],
        ["answered since", { lastReplyAt: NOW - DAY }],
        ["written in since", { lastUserMessageAt: NOW - DAY }],
        ["archived at a time nobody knows", { archivedAt: undefined, updatedAt: undefined }],
    ])("is never due while the chat is %s", (_name, extra) => {
        expect(isRetentionDue(archived(extra), window, NOW)).toBe(false);
    });

    it("counts a chat archived before the archive time was recorded from its last update", () => {
        expect(isRetentionDue(archived({ archivedAt: undefined }), window, NOW)).toBe(true);
    });
});

describe("noticeState", () => {
    const window = { days: 90, since: 0 } as const;
    const notice = (noticeAt: number) => {
        return { noticeAt, quietSince: NOW - 100 * DAY };
    };

    it("waits a full week after the notice", () => {
        expect(noticeState(notice(NOW), archived(), window, NOW)).toBe("waiting");
        expect(noticeState(notice(NOW - RETENTION_NOTICE_MS + 1), archived(), window, NOW)).toBe("waiting");
        expect(noticeState(notice(NOW - RETENTION_NOTICE_MS), archived(), window, NOW)).toBe("ready");
    });

    it("throws the notice away when the window changed after it, went away, or got longer than the chat is old", () => {
        const old = notice(NOW - 8 * DAY);

        expect(noticeState(old, archived(), { days: 30, since: NOW - DAY }, NOW)).toBe("void");
        expect(noticeState(old, archived(), undefined, NOW)).toBe("void");
        expect(noticeState(old, archived(), { days: 365, since: 0 }, NOW)).toBe("void");
    });

    it("throws the notice away when the chat was touched since, even if it is due again", () => {
        expect(noticeState(notice(NOW - 8 * DAY), archived({ updatedAt: NOW - 95 * DAY }), window, NOW)).toBe("void");
    });

    it("does not act on a notice nobody may still find", () => {
        expect(noticeState(notice(NOW - RETENTION_NOTICE_LAPSE_MS), archived(), window, NOW)).toBe("ready");
        expect(noticeState(notice(NOW - RETENTION_NOTICE_LAPSE_MS - 1), archived(), window, NOW)).toBe("void");
    });
});
