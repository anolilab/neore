import { afterEach, describe, expect, it } from "vitest";

import { dropHeldDrafts, readHeldDraft, writeHeldDraft } from "./held-draft";
import type { HeldStep } from "./sync-engine";
import { step } from "./sync-test-kit";

const held: HeldStep[] = [{ id: "a", kind: "edited", mine: step("a", "mine"), theirs: step("a", "theirs") }];

afterEach(() => {
    globalThis.localStorage.clear();
});

describe("the steps kept for a choice", () => {
    it("are kept per account and workflow, and read back", () => {
        expect(writeHeldDraft("u1", "p1", held)).toBe(true);
        expect(readHeldDraft("u1", "p1")).toEqual(held);
        expect(readHeldDraft("u1", "p2")).toEqual([]);
        expect(readHeldDraft("u2", "p1")).toEqual([]);
    });

    it("are removed when none are left, and at sign-out for that account only", () => {
        writeHeldDraft("u1", "p1", held);
        writeHeldDraft("u2", "p1", held);
        writeHeldDraft("u1", "p1", []);

        expect(readHeldDraft("u1", "p1")).toEqual([]);

        writeHeldDraft("u1", "p3", held);
        dropHeldDrafts("u1");

        expect(readHeldDraft("u1", "p3")).toEqual([]);
        expect(readHeldDraft("u2", "p1")).toEqual(held);

        dropHeldDrafts();

        expect(readHeldDraft("u2", "p1")).toEqual([]);
    });

    it("read as nothing when what is stored is not a list of steps", () => {
        globalThis.localStorage.setItem("neore-workflow-held:u1:p1", '{"not":"a list"}');

        expect(readHeldDraft("u1", "p1")).toEqual([]);

        globalThis.localStorage.setItem("neore-workflow-held:u1:p1", "not json");

        expect(readHeldDraft("u1", "p1")).toEqual([]);
    });

    it("say so when the device cannot keep them", () => {
        const full = Object.getOwnPropertyDescriptor(Storage.prototype, "setItem");

        Storage.prototype.setItem = () => {
            throw new Error("quota");
        };

        expect(writeHeldDraft("u1", "p1", held)).toBe(false);

        if (full) {
            Object.defineProperty(Storage.prototype, "setItem", full);
        }
    });
});
