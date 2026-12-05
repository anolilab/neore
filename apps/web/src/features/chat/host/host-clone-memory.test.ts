/**
 * The clone a chat last asked for, kept in the tab: only a well-formed, recent entry of the same chat and session reads back.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { CLONE_MEMORY_MS, forgetClone, recallClone, rememberClone } from "./host-clone-memory";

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
