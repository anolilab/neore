/**
 * The clone a chat last asked for, kept in the tab: only a well-formed, recent entry of the same chat and session reads back.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { clearClones, CLONE_MEMORY_MS, forgetClone, recallClone, rememberClone } from "./host-clone-memory";

beforeEach(() => {
    sessionStorage.clear();
});

describe("host clone memory", () => {
    it("reads back what was kept, for the same chat and session only", () => {
        rememberClone("t1", "s1", { callId: "c1", directory: "neore" }, 1000);

        expect(recallClone("t1", "s1", 2000)).toEqual({ callId: "c1", directory: "neore" });
        expect(recallClone("t1", "s2", 2000)).toBeUndefined();
        expect(recallClone("t2", "s1", 2000)).toBeUndefined();
    });

    it("leaves out a folder name that was not given", () => {
        rememberClone("t1", "s1", { callId: "c1" }, 1000);

        expect(recallClone("t1", "s1", 2000)).toEqual({ callId: "c1" });
    });

    it("forgets on request, and lets an entry go once it is older than a clone can last", () => {
        rememberClone("t1", "s1", { callId: "c1" }, 1000);
        forgetClone("t1", "s1");

        expect(recallClone("t1", "s1", 2000)).toBeUndefined();

        rememberClone("t1", "s1", { callId: "c1" }, 1000);

        expect(recallClone("t1", "s1", 1000 + CLONE_MEMORY_MS)).toEqual({ callId: "c1" });
        expect(recallClone("t1", "s1", 1001 + CLONE_MEMORY_MS)).toBeUndefined();
    });

    it.each([
        ["not JSON", "{"],
        ["no call id", JSON.stringify({ at: 1500 })],
        ["an empty call id", JSON.stringify({ at: 1500, callId: "" })],
        ["no time", JSON.stringify({ callId: "c1" })],
        ["a time in the future", JSON.stringify({ at: 9000, callId: "c1" })],
    ])("ignores an entry with %s", (_name, raw) => {
        sessionStorage.setItem("neore:host-clone:t1:s1", raw);

        expect(recallClone("t1", "s1", 2000)).toBeUndefined();
    });

    it("drops a stale or unreadable entry it reads, instead of leaving the folder name in the tab", () => {
        rememberClone("t1", "s1", { callId: "c1", directory: "neore" }, 1000);

        expect(recallClone("t1", "s1", 1001 + CLONE_MEMORY_MS)).toBeUndefined();
        expect(sessionStorage.getItem("neore:host-clone:t1:s1")).toBeNull();
    });

    it("removes entries gone stale when it writes another, and keeps fresh ones", () => {
        rememberClone("old", "s1", { callId: "c1", directory: "secret" }, 1000);
        rememberClone("recent", "s1", { callId: "c2" }, 1000 + CLONE_MEMORY_MS);
        rememberClone("new", "s1", { callId: "c3" }, 1001 + CLONE_MEMORY_MS);

        expect(sessionStorage.getItem("neore:host-clone:old:s1")).toBeNull();
        expect(sessionStorage.getItem("neore:host-clone:recent:s1")).not.toBeNull();
        expect(sessionStorage.getItem("neore:host-clone:new:s1")).not.toBeNull();
    });

    it("drops every remembered clone when the session ends, and nothing else in the tab", () => {
        sessionStorage.setItem("neore:prompt-queue:t1", "kept");
        rememberClone("t1", "s1", { callId: "c1", directory: "neore" });
        rememberClone("t2", "s2", { callId: "c2" });

        clearClones();

        expect(recallClone("t1", "s1")).toBeUndefined();
        expect(recallClone("t2", "s2")).toBeUndefined();
        expect(sessionStorage).toHaveLength(1);
        expect(sessionStorage.getItem("neore:prompt-queue:t1")).toBe("kept");
    });

    it("does nothing, and says nothing, when the browser refuses storage", () => {
        vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
            throw new DOMException("denied", "SecurityError");
        });
        vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
            throw new DOMException("denied", "QuotaExceededError");
        });

        try {
            expect(() => rememberClone("t1", "s1", { callId: "c1" })).not.toThrow();
            expect(recallClone("t1", "s1")).toBeUndefined();
        } finally {
            vi.restoreAllMocks();
        }
    });
});
