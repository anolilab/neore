import { eventToShortcut } from "@neore/ui/utils/keyboard-shortcuts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { defaultKeyboardShortcuts, useUIStateStore } from "@/features/layout/stores/ui-state-store";

import {
    activeSendAndNextChord,
    holdComposerAutofocusOff,
    holdSendAndNextKey,
    isAllowedSendAndNextChord,
    isComposerAutofocusSuppressed,
    isRecordableSendAndNextPress,
    isSendAndNextChord,
    isSendAndNextKeyPress,
    releaseSendAndNextKey,
    setComposerAutofocusSuppressed,
} from "./send-and-next-binding";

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

    it("answers for the plain Event ProseMirror passes for a Backspace it read from the DOM, without throwing", () => {
        // `keyEvent` in prosemirror-view: a bare `Event` with `key` set, so no `getModifierState` and no modifier flags.
        const event = document.createEvent("Event");

        event.initEvent("keydown", true, true);
        Object.assign(event, { code: "Backspace", key: "Backspace", keyCode: 8 });

        expect(isSendAndNextChord(event as KeyboardEvent, "ctrl+enter", "enter")).toBe(false);
    });

    it("matches nothing while unbound", () => {
        expect(isSendAndNextChord(key({ ctrlKey: true, key: "Enter" }), "", "enter")).toBe(false);
    });
});

describe("isAllowedSendAndNextChord", () => {
    it.each(["ctrl+enter", "cmd+enter", "meta+enter", "alt+enter", "ctrl+shift+enter", "alt+j", "ctrl+shift+s"])("allows %s", (chord) => {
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

    it.each(
        ["backspace", "delete", "arrowleft", "arrowright", "arrowup", "arrowdown", "home", "end"].flatMap((editKey) => [
            `ctrl+${editKey}`,
            `alt+${editKey}`,
            `cmd+${editKey}`,
        ]),
    )("refuses %s, which edits or moves in the editor", (chord) => {
        expect(isAllowedSendAndNextChord(chord)).toBe(false);
        expect(activeSendAndNextChord(chord, "enter")).toBeUndefined();
    });

    it("does not send the draft on Ctrl+Backspace or Alt+Left in a recorded binding", () => {
        expect(isSendAndNextChord(key({ ctrlKey: true, key: "Backspace" }), "ctrl+backspace", "enter")).toBe(false);
        expect(isSendAndNextChord(key({ altKey: true, key: "ArrowLeft" }), "alt+arrowleft", "enter")).toBe(false);
    });

    it("is unbound at runtime, so a plain paste is not taken as a send", () => {
        expect(activeSendAndNextChord("ctrl+shift+v", "enter")).toBeUndefined();
        expect(isSendAndNextChord(key({ ctrlKey: true, key: "V", shiftKey: true }), "ctrl+shift+v", "enter")).toBe(false);
        expect(isSendAndNextChord(key({ key: "V", metaKey: true, shiftKey: true }), "cmd+shift+v", "enter")).toBe(false);
    });
});

describe("undo and redo chords", () => {
    it.each(["cmd+z", "ctrl+z", "cmd+shift+z", "ctrl+shift+z", "ctrl+y", "cmd+y"])("refuses %s, which undoes or redoes", (chord) => {
        expect(isAllowedSendAndNextChord(chord)).toBe(false);
        expect(activeSendAndNextChord(chord, "enter")).toBeUndefined();
        expect(isSendAndNextChord(key({ ctrlKey: true, key: "z" }), "ctrl+z", "enter")).toBe(false);
    });
});

describe("Ctrl+Alt chords", () => {
    it.each(["ctrl+alt+j", "cmd+alt+j", "alt+ctrl+enter"])("refuses %s, which Windows reads as AltGr", (chord) => {
        expect(isAllowedSendAndNextChord(chord)).toBe(false);
    });

    it("never matches a recorded Ctrl+Alt+J at runtime, on any platform", () => {
        expect(activeSendAndNextChord("ctrl+alt+j", "enter")).toBeUndefined();
        expect(isSendAndNextChord(key({ altKey: true, ctrlKey: true, key: "j" }), "ctrl+alt+j", "enter")).toBe(false);

        vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
        expect(isSendAndNextChord(key({ altKey: true, ctrlKey: true, key: "j" }), "ctrl+alt+j", "enter")).toBe(false);
        vi.restoreAllMocks();
    });
});

describe("a binding the command refuses", () => {
    it("is unbound at runtime, so a plain letter in a draft is typed and not sent", () => {
        expect(activeSendAndNextChord("r", "enter")).toBeUndefined();
        expect(isSendAndNextChord(key({ key: "r" }), "r", "enter")).toBe(false);
        expect(isSendAndNextChord(key({ key: " " }), "space", "enter")).toBe(false);
        expect(activeSendAndNextChord("shift+r", "enter")).toBeUndefined();
        expect(isSendAndNextChord(key({ key: "R", shiftKey: true }), "shift+r", "enter")).toBe(false);
    });

    it("does not take Ctrl+R from the composer's prompt search", () => {
        expect(isSendAndNextChord(key({ ctrlKey: true, key: "r" }), "ctrl+r", "enter")).toBe(false);
    });
});

describe("browser-reserved chords", () => {
    it.each([
        "ctrl+tab",
        "ctrl+shift+tab",
        "ctrl+w",
        "ctrl+pageup",
        "ctrl+pagedown",
        "ctrl+t",
        "ctrl+n",
        "ctrl+shift+n",
        "ctrl+shift+t",
        "cmd+w",
        "control+tab",
        "ctrl+p",
        "cmd+p",
        "ctrl+shift+p",
        "ctrl+s",
        "ctrl+o",
        "ctrl+f",
        "ctrl+shift+f",
        "ctrl+g",
        "ctrl+l",
    ])("refuses %s, which the browser takes for its tabs", (chord) => {
        expect(isAllowedSendAndNextChord(chord)).toBe(false);
    });

    it.each(["ctrl+tab", "ctrl+w", "ctrl+pagedown", "ctrl+p", "ctrl+s", "ctrl+l"])("leaves a saved %s unbound at runtime", (chord) => {
        expect(activeSendAndNextChord(chord, "enter")).toBeUndefined();
        const last = chord.split("+").pop() ?? "";

        expect(isSendAndNextChord(key({ ctrlKey: true, key: last }), chord, "enter")).toBe(false);
    });
});

describe("a suggestion list and the held trigger key", () => {
    afterEach(() => {
        releaseSendAndNextKey();
    });

    const enter = (init: KeyboardEventInit = {}) => key({ code: "Enter", key: "Enter", ...init });

    it.each([true, false, undefined])("yields the repeat of the held key, with the editor offering the command: %s", (offered) => {
        holdSendAndNextKey(enter({ ctrlKey: true }));

        expect(isSendAndNextKeyPress(enter({ repeat: true }), offered)).toBe(true);
    });

    it("takes a fresh Enter press as the list's own, and ends the hold", () => {
        holdSendAndNextKey(enter({ ctrlKey: true }));

        expect(isSendAndNextKeyPress(enter(), true)).toBe(false);
        expect(isSendAndNextKeyPress(enter({ repeat: true }), true)).toBe(false);
    });

    it("takes Enter after the key was released as the list's own", () => {
        holdSendAndNextKey(enter({ ctrlKey: true }));
        globalThis.dispatchEvent(new KeyboardEvent("keyup", { code: "Enter", key: "Enter" }));

        expect(isSendAndNextKeyPress(enter({ repeat: true }), true)).toBe(false);
    });
});

describe("the desktop dictation chord", () => {
    it.each(["ctrl+shift+d", "cmd+shift+d", "ctrl+shift+y"])("refuses %s, which the shell takes to start dictation", (chord) => {
        expect(isAllowedSendAndNextChord(chord)).toBe(false);
        expect(activeSendAndNextChord(chord, "enter")).toBeUndefined();
    });
});

describe("window-manager chords", () => {
    it.each(["alt+tab", "alt+f4", "alt+space", "alt+escape", "alt+esc", "alt+shift+tab"])(
        "refuses %s, which Windows takes before the page sees it, and reads a saved one as unbound",
        (chord) => {
            expect(isAllowedSendAndNextChord(chord)).toBe(false);
            expect(activeSendAndNextChord(chord, "enter")).toBeUndefined();
        },
    );

    it("still allows Alt+Enter", () => {
        expect(isAllowedSendAndNextChord("alt+enter")).toBe(true);
    });
});

describe("macOS editing chords", () => {
    it.each([
        "ctrl+d",
        "control+d",
        "cmd+d",
        "ctrl+h",
        "control+h",
        "cmd+h",
        "ctrl+e",
        "control+e",
        "cmd+e",
        "alt+d",
        "ctrl+a",
        "ctrl+k",
        "ctrl+b",
        "ctrl+f",
        "ctrl+n",
        "ctrl+p",
    ])("refuses %s, which deletes forward or back in a text field, and reads a saved one as unbound", (chord) => {
        expect(isAllowedSendAndNextChord(chord)).toBe(false);
        expect(activeSendAndNextChord(chord, "enter")).toBeUndefined();
    });

    it("still allows Ctrl+Shift+H", () => {
        expect(isAllowedSendAndNextChord("ctrl+shift+h")).toBe(true);
    });
});

describe("a chord another action took after the command was stored", () => {
    afterEach(() => {
        useUIStateStore.setState({
            keyboardShortcuts: { ...defaultKeyboardShortcuts },
            preferences: { ...useUIStateStore.getState().preferences, sendBehavior: "enter" },
        });
    });

    it("is not the command's when send mode goes back to Enter, in the editor's chord match too", () => {
        // In Ctrl+Enter mode the stored default is inactive, so Cmd/Ctrl+Enter was recorded for archive and saved.
        useUIStateStore.setState({
            keyboardShortcuts: { ...defaultKeyboardShortcuts, archiveThread: "ctrl+enter", sendAndNextThread: "ctrl+enter" },
            preferences: { ...useUIStateStore.getState().preferences, sendBehavior: "modEnter" },
        });
        expect(activeSendAndNextChord("ctrl+enter", "modEnter")).toBeUndefined();

        // Back in Enter mode the stored chord would be active, but archive owns it now.
        useUIStateStore.setState({ preferences: { ...useUIStateStore.getState().preferences, sendBehavior: "enter" } });

        expect(activeSendAndNextChord("ctrl+enter", "enter")).toBeUndefined();
        expect(isSendAndNextChord(key({ ctrlKey: true, key: "Enter" }), "ctrl+enter", "enter")).toBe(false);
        expect(isSendAndNextKeyPress(key({ ctrlKey: true, key: "Enter" }), true)).toBe(false);
    });

    it("is the command's again once nothing else uses the chord", () => {
        expect(activeSendAndNextChord("ctrl+enter", "enter")).toBe("ctrl+enter");
    });
});

describe("autofocus holds of overlapping handoffs", () => {
    afterEach(() => {
        setComposerAutofocusSuppressed(false);
    });

    it("comes back only when every handoff has released its own hold, each counting once", () => {
        const first = holdComposerAutofocusOff();
        const second = holdComposerAutofocusOff();

        expect(isComposerAutofocusSuppressed()).toBe(true);
        first();
        first();
        // The second handoff is still pending: the first one's release (twice) must not lift its hold.
        expect(isComposerAutofocusSuppressed()).toBe(true);
        second();
        expect(isComposerAutofocusSuppressed()).toBe(false);
    });
});

describe("a key that pastes by position", () => {
    it("is not the command's chord on a layout where that position types another letter", () => {
        // Dvorak: the key in QWERTY's V position types K, so Ctrl+Shift+K recorded for the command is that position's plain paste.
        expect(isSendAndNextChord(key({ code: "KeyV", ctrlKey: true, key: "K", shiftKey: true }), "ctrl+shift+k", "enter")).toBe(false);
        expect(isSendAndNextChord(key({ code: "KeyZ", ctrlKey: true, key: ";", shiftKey: true }), "ctrl+shift+;", "enter")).toBe(false);
        // The same letter from its own position is the command's.
        expect(isSendAndNextChord(key({ code: "KeyK", ctrlKey: true, key: "K", shiftKey: true }), "ctrl+shift+k", "enter")).toBe(true);
    });
});

describe("macOS window and app keys", () => {
    it.each(["cmd+q", "cmd+m", "cmd+w", "cmd+h", "cmd+,", "cmd+`", "cmd+shift+q", "ctrl+q"])(
        "refuses %s, which the system takes before the page sees it, and reads a saved one as unbound",
        (chord) => {
            expect(isAllowedSendAndNextChord(chord)).toBe(false);
            expect(activeSendAndNextChord(chord, "enter")).toBeUndefined();
        },
    );
});

describe("the recorder and the matcher", () => {
    // Presses as a keyboard sends them: [init, whether the settings recorder may take it].
    const presses: ReadonlyArray<[KeyboardEventInit, boolean]> = [
        [{ code: "Enter", ctrlKey: true, key: "Enter", shiftKey: true }, true],
        [{ code: "KeyK", ctrlKey: true, key: "K", shiftKey: true }, true],
        [{ altKey: true, code: "Enter", key: "Enter" }, true],
        // The editor's paste position on a layout that types K there.
        [{ code: "KeyV", ctrlKey: true, key: "K", shiftKey: true }, false],
        // The key in the undo position on a layout that types a semicolon there.
        [{ code: "KeyZ", ctrlKey: true, key: ";", shiftKey: true }, false],
        // A character typed with AltGr.
        [{ altKey: true, code: "KeyQ", ctrlKey: true, key: "@" }, false],
    ];

    it.each(presses)("records a press only if it then fires: %j", (init, recordable) => {
        const press = key(init);

        expect(isRecordableSendAndNextPress(press)).toBe(recordable);

        if (recordable) {
            expect(isSendAndNextChord(press, eventToShortcut(press), "enter")).toBe(true);
        }
    });
});
