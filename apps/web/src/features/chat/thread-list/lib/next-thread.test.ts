import { describe, expect, it } from "vitest";

import { pickNextThread } from "./next-thread";

describe("pickNextThread", () => {
    const order = ["a", "b", "c"];

    it("opens the thread after the current one in the sidebar's order", () => {
        expect(pickNextThread(order, "a")).toEqual({ threadId: "b", type: "thread" });
        expect(pickNextThread(order, "b")).toEqual({ threadId: "c", type: "thread" });
    });

    it("opens the new-chat view after the last thread", () => {
        expect(pickNextThread(order, "c")).toEqual({ type: "new" });
    });

    it("opens the new-chat view from a list of one thread", () => {
        expect(pickNextThread(["only"], "only")).toEqual({ type: "new" });
    });

    it("stays when the current thread is not in the list", () => {
        expect(pickNextThread(order, "z")).toEqual({ type: "stay" });
    });

    it("stays when the list is empty or there is no current thread", () => {
        expect(pickNextThread([], "a")).toEqual({ type: "stay" });
        expect(pickNextThread(order, undefined)).toEqual({ type: "stay" });
    });
});
