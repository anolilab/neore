import { describe, expect, it } from "vitest";

import { activeSendAndNextChord, isSendAndNextChord } from "./send-and-next-binding";

const key = (init: KeyboardEventInit) => new KeyboardEvent("keydown", init);

describe("activeSendAndNextChord", () => {
    it("keeps Cmd/Ctrl+Enter while Enter sends", () => {
        expect(activeSendAndNextChord("ctrl+enter", "enter")).toBe("ctrl+enter");
    });

    it.each(["modEnter", "button", "shiftEnter"] as const)("leaves Cmd/Ctrl+Enter unbound when the send setting is %s", (behavior) => {
        expect(activeSendAndNextChord("ctrl+enter", behavior)).toBeUndefined();
        expect(activeSendAndNextChord("cmd+enter", behavior)).toBeUndefined();
    });

    it("keeps another recorded chord in every send mode", () => {
        expect(activeSendAndNextChord("ctrl+shift+enter", "modEnter")).toBe("ctrl+shift+enter");
        expect(activeSendAndNextChord("alt+enter", "button")).toBe("alt+enter");
    });

    it("is unbound when the binding is empty or absent", () => {
        expect(activeSendAndNextChord("", "enter")).toBeUndefined();
        expect(activeSendAndNextChord(undefined, "enter")).toBeUndefined();
    });
});

describe("isSendAndNextChord", () => {
    it("matches Ctrl+Enter and Cmd+Enter alike while Enter sends", () => {
        expect(isSendAndNextChord(key({ ctrlKey: true, key: "Enter" }), "ctrl+enter", "enter")).toBe(true);
        expect(isSendAndNextChord(key({ key: "Enter", metaKey: true }), "ctrl+enter", "enter")).toBe(true);
    });

    it("does not match plain Enter or Shift+Enter", () => {
        expect(isSendAndNextChord(key({ key: "Enter" }), "ctrl+enter", "enter")).toBe(false);
        expect(isSendAndNextChord(key({ key: "Enter", shiftKey: true }), "ctrl+enter", "enter")).toBe(false);
    });

    it("never shares the send chord when Cmd/Ctrl+Enter sends", () => {
        expect(isSendAndNextChord(key({ ctrlKey: true, key: "Enter" }), "ctrl+enter", "modEnter")).toBe(false);
    });

    it("matches a rebound chord in any send mode", () => {
        expect(isSendAndNextChord(key({ ctrlKey: true, key: "Enter", shiftKey: true }), "ctrl+shift+enter", "modEnter")).toBe(true);
    });

    it("matches nothing while unbound", () => {
        expect(isSendAndNextChord(key({ ctrlKey: true, key: "Enter" }), "", "enter")).toBe(false);
    });
});
