import { describe, expect, it, vi } from "vitest";

import { activeSendAndNextChord, isAllowedSendAndNextChord, isSendAndNextChord } from "./send-and-next-binding";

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

    it("does not match a character typed with AltGr, whether the browser reports AltGraph or Ctrl and Alt together on Windows", () => {
        expect(isSendAndNextChord(key({ altKey: true, ctrlKey: true, key: "q", modifierAltGraph: true }), "ctrl+alt+q", "enter")).toBe(false);
        expect(isSendAndNextChord(key({ altKey: true, key: "q", modifierAltGraph: true }), "alt+q", "enter")).toBe(false);
        expect(isSendAndNextChord(key({ altKey: true, key: "q" }), "alt+q", "enter")).toBe(true);

        vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");

        expect(isSendAndNextChord(key({ altKey: true, ctrlKey: true, key: "q" }), "ctrl+alt+q", "enter")).toBe(false);
        vi.restoreAllMocks();
    });

    it("matches nothing while unbound", () => {
        expect(isSendAndNextChord(key({ ctrlKey: true, key: "Enter" }), "", "enter")).toBe(false);
    });
});

describe("isAllowedSendAndNextChord", () => {
    it.each(["ctrl+enter", "cmd+enter", "meta+enter", "alt+enter", "ctrl+shift+enter", "ctrl+alt+j", "ctrl+shift+s"])("allows %s", (chord) => {
        expect(isAllowedSendAndNextChord(chord)).toBe(true);
    });

    it.each(["r", "enter", "space", "ctrl+space", "shift+r", "shift+1", "shift+enter", "arrowdown"])(
        "refuses %s, which types text or has no Cmd/Ctrl or Alt",
        (chord) => {
            expect(isAllowedSendAndNextChord(chord)).toBe(false);
        },
    );

    it.each(["ctrl+r", "control+r", "cmd+r", "ctrl+k", "ctrl+shift+n", "ctrl+b", "ctrl+a", "control+alt+1"])(
        "refuses %s, which another command answers to",
        (chord) => {
            expect(isAllowedSendAndNextChord(chord)).toBe(false);
        },
    );
});

describe("clipboard chords", () => {
    it.each([
        "cmd+shift+v",
        "ctrl+shift+v",
        "meta+shift+v",
        "ctrl+shift+x",
        "ctrl+shift+c",
        "ctrl+alt+shift+v",
        "ctrl+v",
        "cmd+x",
        "cmd+c",
        "ctrl+insert",
        "ctrl+shift+insert",
        "alt+shift+insert",
        "alt+shift+delete",
    ])("refuses %s, which pastes, cuts or copies", (chord) => {
        expect(isAllowedSendAndNextChord(chord)).toBe(false);
    });

    it("still allows Cmd+Enter", () => {
        expect(isAllowedSendAndNextChord("cmd+enter")).toBe(true);
    });

    it("is unbound at runtime, so a plain paste is not taken as a send", () => {
        expect(activeSendAndNextChord("ctrl+shift+v", "enter")).toBeUndefined();
        expect(isSendAndNextChord(key({ ctrlKey: true, key: "V", shiftKey: true }), "ctrl+shift+v", "enter")).toBe(false);
        expect(isSendAndNextChord(key({ key: "V", metaKey: true, shiftKey: true }), "cmd+shift+v", "enter")).toBe(false);
    });
});

describe("a binding the command refuses", () => {
    it("is unbound at runtime, so a plain letter in a draft is typed and not sent", () => {
        expect(activeSendAndNextChord("r", "enter")).toBeUndefined();
        expect(isSendAndNextChord(key({ key: "r" }), "r", "enter")).toBe(false);
        expect(isSendAndNextChord(key({ key: " " }), "space", "enter")).toBe(false);
    });

    it("does not take Ctrl+R from the composer's prompt search", () => {
        expect(isSendAndNextChord(key({ ctrlKey: true, key: "r" }), "ctrl+r", "enter")).toBe(false);
    });
});
