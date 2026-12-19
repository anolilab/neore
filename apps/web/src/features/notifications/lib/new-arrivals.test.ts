import { describe, expect, it } from "vitest";

import { findNewArrivals, nativeAlertOptions, pickAlertArrival } from "./new-arrivals";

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
        const arrivals = [{ type: "task" }, { type: "tool_approval" }, { type: "ask_user" }];

        expect(pickAlertArrival(arrivals)).toBe(arrivals[1]);
    });

    it("takes the newest otherwise, and nothing when there are no arrivals", () => {
        const arrivals = [{ type: "task" }, { type: "eval" }];

        expect(pickAlertArrival(arrivals)).toBe(arrivals[0]);
        expect(pickAlertArrival([])).toBeUndefined();
    });
});

describe("nativeAlertOptions", () => {
    it("names the click target and a per-notification tag", () => {
        expect(nativeAlertOptions({ _id: "n1", link: "/chat/abc", type: "task" }, "/chat/other")).toEqual({ alwaysShow: false, path: "/chat/abc", tag: "n1" });
    });

    it.each(["ask_user", "secret_request", "tool_approval"])("shows a waiting %s over a focused window when its chat is not the open one", (type) => {
        expect(nativeAlertOptions({ _id: "n1", link: "/chat/abc", type }, "/chat/other").alwaysShow).toBe(true);
        expect(nativeAlertOptions({ _id: "n1", link: "/chat/abc", type }, "/dashboard").alwaysShow).toBe(true);
    });

    it("does not override the focused window for the chat that is already open", () => {
        expect(nativeAlertOptions({ _id: "n1", link: "/chat/abc?x=1", type: "tool_approval" }, "/chat/abc").alwaysShow).toBe(false);
    });

    it("is not fooled by a trailing slash on the open chat, and still alerts for another chat whose id starts the same", () => {
        expect(nativeAlertOptions({ _id: "n1", link: "/chat/abc", type: "ask_user" }, "/chat/abc/").alwaysShow).toBe(false);
        expect(nativeAlertOptions({ _id: "n1", link: "/chat/abcd", type: "ask_user" }, "/chat/abc").alwaysShow).toBe(true);
    });

    it("passes no path for a notification without a link", () => {
        expect(nativeAlertOptions({ _id: "n1", type: "tool_approval" }, "/chat").path).toBeUndefined();
    });
});
