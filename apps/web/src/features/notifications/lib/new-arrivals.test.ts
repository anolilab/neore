import { describe, expect, it } from "vitest";

import { findNewArrivals, nativeAlertOptions, pickAlertArrival, wantedArrivals } from "./new-arrivals";

const ABC = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const OTHER = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";

const item = (id: string, read = false) => {
    return { _id: id, read };
};

describe("findNewArrivals", () => {
    it("announces nothing on the first snapshot", () => {
        expect(findNewArrivals(undefined, [item("a"), item("b")])).toEqual([]);
    });

    it("announces unread items not seen before", () => {
        expect(findNewArrivals(new Set(["a"]), [item("c"), item("b", true), item("a")])).toEqual([item("c")]);
    });

    it("announces nothing when an item is only marked read", () => {
        expect(findNewArrivals(new Set(["a"]), [item("a", true)])).toEqual([]);
    });
});

describe("pickAlertArrival", () => {
    it("prefers a run that waits for the person over a newer finished one", () => {
        const arrivals = [{ type: "task" as const }, { type: "tool_approval" as const }, { type: "ask_user" as const }];

        expect(pickAlertArrival(arrivals)).toBe(arrivals[1]);
    });

    it("takes the newest otherwise, and nothing when there are no arrivals", () => {
        const arrivals = [{ type: "task" as const }, { type: "eval" as const }];

        expect(pickAlertArrival(arrivals)).toBe(arrivals[0]);
        expect(pickAlertArrival([])).toBeUndefined();
    });
});

describe("nativeAlertOptions", () => {
    it("names the click target and a per-notification dedupe key, with the legacy `tag` carrying the same value", () => {
        expect(nativeAlertOptions({ _id: "n1", link: `/chat/${ABC}`, type: "task" }, OTHER)).toStrictEqual({
            alwaysShow: false,
            dedupeKey: "n1",
            path: `/chat/${ABC}`,
            tag: "n1",
        });
    });

    it.each(["ask_user", "secret_request", "tool_approval"] as const)("shows a waiting %s over a focused window when its chat is not the open one", (type) => {
        expect(nativeAlertOptions({ _id: "n1", link: `/chat/${ABC}`, type }, OTHER).alwaysShow).toBe(true);
        expect(nativeAlertOptions({ _id: "n1", link: `/chat/${ABC}`, type }, undefined).alwaysShow).toBe(true);
    });

    it("does not override the focused window for the chat that is already open", () => {
        expect(nativeAlertOptions({ _id: "n1", link: `/chat/${ABC}?x=1`, type: "tool_approval" }, ABC).alwaysShow).toBe(false);
    });

    it("reads a link with a trailing slash as the same chat, and still alerts for another chat", () => {
        expect(nativeAlertOptions({ _id: "n1", link: `/chat/${ABC}/`, type: "ask_user" }, ABC).alwaysShow).toBe(false);
        expect(nativeAlertOptions({ _id: "n1", link: `/chat/${OTHER}`, type: "ask_user" }, ABC).alwaysShow).toBe(true);
    });

    it("shows a waiting row whose link is not a chat", () => {
        expect(nativeAlertOptions({ _id: "n1", link: "/tasks", type: "tool_approval" }, ABC).alwaysShow).toBe(true);
    });

    it("passes no path for a notification without a link", () => {
        expect(nativeAlertOptions({ _id: "n1", type: "tool_approval" }, undefined).path).toBeUndefined();
    });
});

describe("wantedArrivals", () => {
    const finished = { outcome: "success" as const, type: "task" as const };
    const failed = { outcome: "failure" as const, type: "task" as const };
    const approval = { type: "tool_approval" as const };
    const brief = { type: "daily_brief" as const };

    it("keeps everything while the settings are unknown or never chosen", () => {
        expect(wantedArrivals([finished, failed, approval, brief], undefined)).toHaveLength(4);
        expect(wantedArrivals([finished, failed, approval, brief], {})).toHaveLength(4);
    });

    it("drops only the event that is switched off, and never an approval because finished is off", () => {
        expect(wantedArrivals([finished, failed, approval, brief], { pushFinishedEnabled: false })).toStrictEqual([failed, approval, brief]);
        expect(wantedArrivals([finished, failed, approval, brief], { pushInputEnabled: false })).toStrictEqual([finished, failed, brief]);
    });

    it("files a round that waits for the person under input, as the server does, whatever its outcome", () => {
        const needsReview = { outcome: "failure" as const, type: "task" as const, waitsForPerson: true };

        expect(wantedArrivals([needsReview], { pushFailedEnabled: false })).toStrictEqual([needsReview]);
        expect(wantedArrivals([needsReview], { pushInputEnabled: false })).toStrictEqual([]);
    });

    it("keeps a row of no event whatever the switches say", () => {
        expect(wantedArrivals([brief], { pushFailedEnabled: false, pushFinishedEnabled: false, pushInputEnabled: false })).toStrictEqual([brief]);
    });
});
