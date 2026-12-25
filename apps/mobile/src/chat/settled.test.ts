import { describe, expect, it } from "vitest";

import type { ThreadRow } from "@/offline/types";

import { buildListItems } from "./collections/list-items";
import { isSettledRow, settleInputsOf } from "./settled";

const DAY = 24 * 60 * 60 * 1000;
const NOW = 100 * DAY;

const row = (id: string, extra: Partial<ThreadRow> = {}): ThreadRow => {
    return {
        id,
        lastReplyAt: NOW - 8 * DAY,
        settle: { isPinned: false },
        status: "active",
        syncedAt: NOW,
        title: id,
        updatedAt: NOW - 8 * DAY,
        ...extra,
    };
};

const WEEK = settleInputsOf({ settleIdleChatsAfterDays: 7 }, { complete: true, threadIds: ["scheduled"] });

describe("isSettledRow", () => {
    it("settles a live idle row, and none that is scheduled, pinned, or a saved copy", () => {
        expect(isSettledRow(row("quiet"), WEEK, NOW)).toBe(true);
        expect(isSettledRow(row("scheduled"), WEEK, NOW)).toBe(false);
        expect(isSettledRow(row("pinned", { settle: { isPinned: true } }), WEEK, NOW)).toBe(false);
        expect(isSettledRow(row("saved", { settle: undefined }), WEEK, NOW)).toBe(false);
    });

    it("settles nothing while the setting is off or the schedules were read in part", () => {
        expect(isSettledRow(row("quiet"), settleInputsOf(null, { complete: true, threadIds: [] }), NOW)).toBe(false);
        expect(isSettledRow(row("quiet"), settleInputsOf({ settleIdleChatsAfterDays: 7 }, { complete: false, threadIds: [] }), NOW)).toBe(false);
    });
});

describe("the Settled group of the list", () => {
    const threads = [row("new", { updatedAt: NOW }), row("quiet")];
    const build = (isSettledOpen: boolean, rows = threads) =>
        buildListItems({
            collapsed: new Set(),
            collections: [],
            isSettled: (thread) => isSettledRow(thread, WEEK, NOW),
            isSettledOpen,
            isSnoozedOpen: true,
            now: NOW,
            showStatus: true,
            threads: rows,
        }).map((item) => item.key);

    it("folds the settled chats under one header at the end, and lists them when it is opened", () => {
        expect(build(false)).toEqual(["new", "settled"]);
        expect(build(true)).toEqual(["new", "settled", "quiet"]);
    });

    it("keeps an idle chat that is snoozed with the snoozed ones, and lists it once", () => {
        expect(build(true, [...threads, row("later", { snoozedUntil: NOW + DAY })])).toEqual(["snoozed", "later", "new", "settled", "quiet"]);
    });
});
