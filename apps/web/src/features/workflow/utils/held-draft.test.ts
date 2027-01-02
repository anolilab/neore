import { afterEach, describe, expect, it } from "vitest";

import { dropHeldDrafts } from "./held-draft";
import { openDraftSession, readHeldDraft, writeHeldDraft } from "./held-draft-store";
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
        writeHeldDraft("u1", "p1", [], ["a"]);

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

    it("are merged by step: two tabs that hold different steps keep each other's, and a step chosen is taken out by the tab that chose it", () => {
        const other: HeldStep = { id: "b", kind: "removed", mine: null, theirs: step("b", "theirs") };

        writeHeldDraft("u1", "p1", held);
        writeHeldDraft("u1", "p1", [other]);

        expect(readHeldDraft("u1", "p1").map((item) => item.id)).toEqual(["a", "b"]);

        writeHeldDraft("u1", "p1", [], ["a"]);

        expect(readHeldDraft("u1", "p1").map((item) => item.id)).toEqual(["b"]);

        // A step both tabs hold is the newer tab's version.
        writeHeldDraft("u1", "p1", [{ ...other, theirs: step("b", "newer") }]);

        expect(readHeldDraft("u1", "p1")).toEqual([{ ...other, theirs: step("b", "newer") }]);
    });

    it("do not leave an older version behind when the device is full: the older one would be offered later as if it were the latest", () => {
        writeHeldDraft("u1", "p1", held);

        const full = Object.getOwnPropertyDescriptor(Storage.prototype, "setItem");

        Storage.prototype.setItem = () => {
            throw new Error("quota");
        };

        expect(writeHeldDraft("u1", "p1", [{ ...held[0]!, mine: step("a", "typed on") }])).toBe(false);

        if (full) {
            Object.defineProperty(Storage.prototype, "setItem", full);
        }

        expect(readHeldDraft("u1", "p1")).toEqual([]);
    });

    it("are not written again by a page that was open at sign-out: an editor closed after the clean-up keeps nothing on the device", () => {
        const opened = openDraftSession("u1");

        writeHeldDraft("u1", "p1", held, [], opened);
        dropHeldDrafts("u1");

        expect(readHeldDraft("u1", "p1")).toEqual([]);

        // The page closes its editor after the sign-out has cleaned up: what it would keep is not kept.
        expect(writeHeldDraft("u1", "p1", held, [], opened)).toBe(true);
        expect(readHeldDraft("u1", "p1")).toEqual([]);

        // An editor opened after it (the next sign-in) keeps as usual.
        expect(writeHeldDraft("u1", "p1", held, [], openDraftSession("u1"))).toBe(true);
        expect(readHeldDraft("u1", "p1")).toEqual(held);
    });

    it("are not written either after another tab cleaned up the account's drafts: its marker, not this module's count, says so", () => {
        const opened = openDraftSession("u1");

        // Another tab signs out: it removes the keys and writes the marker, and this tab's module never hears of it.
        globalThis.localStorage.setItem("neore-draft-cleared:u1", "1:abc");

        expect(writeHeldDraft("u1", "p1", held, [], opened)).toBe(true);
        expect(readHeldDraft("u1", "p1")).toEqual([]);

        // A clear of every account counts too, and a clear of another account does not.
        writeHeldDraft("u1", "p1", held, [], openDraftSession("u1"));
        globalThis.localStorage.setItem("neore-draft-cleared:u2", "1:abc");

        expect(writeHeldDraft("u1", "p2", held, [], openDraftSession("u1"))).toBe(true);
        expect(readHeldDraft("u1", "p2")).toEqual(held);

        const later = openDraftSession("u1");

        globalThis.localStorage.setItem("neore-draft-cleared:*", "2:def");
        writeHeldDraft("u1", "p3", held, [], later);

        expect(readHeldDraft("u1", "p3")).toEqual([]);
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
