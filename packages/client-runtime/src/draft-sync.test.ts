import { describe, expect, it } from "vitest";

import type { LocalDraft } from "./draft-sync";
import { DRAFT_SAVE_ON_LEAVE_CHARS, draftSaveDelay, draftToSave, judgeArrival, judgeEnd } from "./draft-sync";

describe("draftSaveDelay", () => {
    it.each([
        ["waits for the pause", { editedAt: 10_000, length: 10, now: 10_000, savedAt: undefined }, 3000],
        ["keeps saves apart while somebody pauses often", { editedAt: 10_000, length: 10, now: 13_000, savedAt: 5000 }, 12_000],
        ["is due once both are over", { editedAt: 10_000, length: 10, now: 40_000, savedAt: 5000 }, 0],
        ["leaves a long text to the moment its box is left", { editedAt: 0, length: DRAFT_SAVE_ON_LEAVE_CHARS + 1, now: 0, savedAt: undefined }, undefined],
    ])("%s", (_name, input, delay) => {
        expect(draftSaveDelay(input)).toBe(delay);
    });
});

describe("draftToSave", () => {
    const start = ["sk", "-proj-"].join("");

    it("lets a key typed in two parts out at no save between them", () => {
        expect(draftToSave(`my key is ${start}a1B2`)).toBe("later");
        expect(draftToSave(`my key is ${start}a1B2c3D4e5F6g7H8i9J0k1L2m3N4`)).toBe("held");
        expect(draftToSave("my key is [secret-k3f9], use it")).toBe("held");
    });

    it("asks at the caret, not at the end alone", () => {
        const text = `put ${start}a1 in the file`;

        expect(draftToSave(text, `put ${start}a1`.length)).toBe("later");
        expect(draftToSave(text)).toBe("whole");
    });
});

const local = (fields: Partial<LocalDraft> = {}): LocalDraft => {
    return { draftId: "a", isEdited: false, revision: 1, text: "one", ...fields };
};

describe("judgeArrival", () => {
    it.each([
        ["fills a box nobody wrote in", undefined, { draftId: "a", revision: 1, text: "one" }, true, "fill"],
        ["fills an empty box", local({ draftId: "b", text: "" }), { draftId: "a", revision: 1, text: "one" }, true, "fill"],
        ["does not bring back what was just sent here", local({ text: "" }), { draftId: "a", revision: 1, text: "one" }, false, "nothing"],
        [
            "does nothing for the version that is here, edited or not",
            local({ isEdited: true, text: "one two" }),
            { draftId: "a", revision: 1, text: "one" },
            false,
            "nothing",
        ],
        ["takes a newer version where nobody writes", local(), { draftId: "a", revision: 2, text: "one two" }, false, "fill"],
        ["offers it where somebody has the caret", local(), { draftId: "a", revision: 2, text: "one two" }, true, "offer"],
        ["lets the person choose when both changed", local({ isEdited: true, text: "one!" }), { draftId: "a", revision: 2, text: "one two" }, false, "choose"],
        ["lets the person choose between two drafts of one chat", local(), { draftId: "b", revision: 9, text: "else" }, false, "choose"],
        ["joins the same words silently", local({ isEdited: true, revision: undefined }), { draftId: "b", revision: 9, text: "one" }, true, "adopt"],
        ["leaves the box alone when the text stayed on the other device", local(), { draftId: "a", held: true as const, revision: 2 }, false, "nothing"],
    ] as const)("%s", (_name, here, remote, isTyping, expected) => {
        expect(judgeArrival(here, remote, isTyping)).toBe(expected);
    });
});

describe("judgeEnd", () => {
    it("clears only an untouched copy the server knew", () => {
        expect(judgeEnd(local(), { revision: 1 })).toBe("clear");
        expect(judgeEnd(local({ isEdited: true }), { revision: 1 })).toBe("keep");
        expect(judgeEnd(local({ revision: undefined }), { revision: 1 })).toBe("keep");
        // What was sent is an earlier version than the one here.
        expect(judgeEnd(local({ revision: 2 }), { revision: 1 })).toBe("keep");
    });
});
