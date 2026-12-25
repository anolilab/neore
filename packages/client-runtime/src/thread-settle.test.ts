import { describe, expect, it } from "vitest";

import type { SettleThreadState } from "./thread-settle";
import { isSettledThread, settleDaysOf } from "./thread-settle";

const DAY = 24 * 60 * 60 * 1000;
const NOW = 100 * DAY;

/** A finished chat with nothing pending, quiet for ten days. */
const quiet = (extra: Partial<SettleThreadState> = {}): SettleThreadState => {
    return { lastReplyAt: NOW - 10 * DAY, scheduled: false, status: "active", updatedAt: NOW - 10 * DAY, ...extra };
};

describe("isSettledThread", () => {
    it("settles a chat that has been idle for the chosen days, and not a moment earlier", () => {
        expect(isSettledThread(quiet(), 7, NOW)).toBe(true);
        expect(isSettledThread(quiet(), 14, NOW)).toBe(false);
        expect(isSettledThread(quiet({ lastReplyAt: NOW - 7 * DAY, updatedAt: undefined }), 7, NOW)).toBe(true);
        expect(isSettledThread(quiet({ lastReplyAt: NOW - 7 * DAY + 1, updatedAt: undefined }), 7, NOW)).toBe(false);
    });

    it("settles nothing while the setting is off or holds a value it does not offer", () => {
        for (const value of [undefined, null, 0, 1, 5, -3, 3.5, "7", Number.NaN]) {
            expect(isSettledThread(quiet(), settleDaysOf(value), NOW), String(value)).toBe(false);
        }
    });

    it.each<[string, Partial<SettleThreadState>]>([
        ["a new message", { lastUserMessageAt: NOW - DAY }],
        ["a new reply", { lastReplyAt: NOW - DAY }],
        ["a run in flight", { status: "running" }],
        ["a failed run", { status: "error" }],
        ["a pending approval", { awaitingInput: "approval" }],
        ["a question", { awaitingInput: "question" }],
        ["a background command that waits for the person", { inputNeededUntil: NOW + DAY }],
        ["a pull request event", { pullRequestEventAt: NOW - DAY }],
        ["a schedule that writes to it", { scheduled: true }],
        ["schedules that are not known", { scheduled: undefined }],
        ["a snooze", { snoozedUntil: NOW + DAY }],
        ["a pin", { isPinned: true }],
        ["being taken out of the archive", { updatedAt: NOW - DAY }],
        ["an archived chat", { status: "archived" }],
    ])("keeps or brings back a chat for %s", (_name, extra) => {
        expect(isSettledThread(quiet(extra), 3, NOW)).toBe(false);
    });
});
