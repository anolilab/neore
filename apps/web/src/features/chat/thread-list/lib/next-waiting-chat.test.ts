import { describe, expect, it } from "vitest";

import { pickNextWaitingChat } from "./next-waiting-chat";

describe("pickNextWaitingChat", () => {
    it("opens the first waiting chat from a chat that does not wait, and from no chat", () => {
        expect(pickNextWaitingChat(["a", "b", "c"], "other")).toBe("a");
        expect(pickNextWaitingChat(["a", "b", "c"], undefined)).toBe("a");
    });

    it("goes to the one after the open waiting chat, and starts over after the last", () => {
        expect(pickNextWaitingChat(["a", "b", "c"], "a")).toBe("b");
        expect(pickNextWaitingChat(["a", "b", "c"], "c")).toBe("a");
        expect(pickNextWaitingChat(["a"], "a")).toBe("a");
    });

    it("has nothing to open when none waits", () => {
        expect(pickNextWaitingChat([], "a")).toBeUndefined();
    });
});
