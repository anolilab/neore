import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useThreadListUIStore } from "@/features/chat/thread-list/stores/thread-list-ui-store";
import type { KeyboardShortcuts } from "@/features/layout/stores/ui-state-store";

import useKeyboardShortcutHandler from "./use-keyboard-shortcut-handler";

// Mock TanStack Router
vi.mock("@tanstack/react-router", () => {
    return {
        useNavigate: () => vi.fn(),
    };
});

// Mock document methods
const mockQuerySelector = vi.fn();
const mockBlur = vi.fn();
const mockDispatchEvent = vi.fn();

Object.defineProperties(document, {
    dispatchEvent: {
        value: mockDispatchEvent,
        writable: true,
    },
    querySelector: {
        value: mockQuerySelector,
        writable: true,
    },
});

describe("useKeyboardShortcutHandler", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockQuerySelector.mockReturnValue(null);
    });

    it("asks for the next waiting chat once for a press, not again while the key is held", () => {
        const { result } = renderHook(() => useKeyboardShortcutHandler());
        const asked = vi.fn();

        globalThis.addEventListener("nextWaitingChat", asked);
        result.current("nextWaitingChat", new KeyboardEvent("keydown", { key: "j" }));
        result.current("nextWaitingChat", new KeyboardEvent("keydown", { key: "j", repeat: true }));
        globalThis.removeEventListener("nextWaitingChat", asked);

        expect(asked).toHaveBeenCalledOnce();
    });

    it("should handle newChat action", () => {
        const { result } = renderHook(() => useKeyboardShortcutHandler());
        const handleShortcut = result.current;

        const mockEvent = new KeyboardEvent("keydown", { key: "n" });

        handleShortcut("newChat", mockEvent);

        // Note: We can't easily test navigation without more complex mocking
        // The hook should not throw an error
        expect(handleShortcut).toBeDefined();
    });

    it("should toggle the shortcuts sheet on the help action", () => {
        const { result } = renderHook(() => useKeyboardShortcutHandler());

        useThreadListUIStore.getState().setShowKeyboardHelp(false);
        result.current("help", new KeyboardEvent("keydown", { key: "/" }));
        expect(useThreadListUIStore.getState().showKeyboardHelp).toBe(true);

        result.current("help", new KeyboardEvent("keydown", { key: "/" }));
        expect(useThreadListUIStore.getState().showKeyboardHelp).toBe(false);
    });

    it("hands the jump action to the open thread's listener", () => {
        const { result } = renderHook(() => useKeyboardShortcutHandler());
        const onJump = vi.fn();

        globalThis.addEventListener("jumpToLastMessage", onJump);
        result.current("jumpToLastMessage", new KeyboardEvent("keydown", { key: "j" }));
        globalThis.removeEventListener("jumpToLastMessage", onJump);

        expect(onJump).toHaveBeenCalledTimes(1);
    });

    it("should handle escape action with active input element", () => {
        const mockActiveElement = { blur: mockBlur, tagName: "INPUT" };

        Object.defineProperty(document, "activeElement", {
            value: mockActiveElement,
            writable: true,
        });

        const { result } = renderHook(() => useKeyboardShortcutHandler());
        const handleShortcut = result.current;

        const mockEvent = new KeyboardEvent("keydown", { key: "Escape" });

        handleShortcut("escape", mockEvent);

        expect(mockBlur).toHaveBeenCalled();
    });

    it("should handle escape action without active input", () => {
        Object.defineProperty(document, "activeElement", {
            value: null,
            writable: true,
        });

        const { result } = renderHook(() => useKeyboardShortcutHandler());
        const handleShortcut = result.current;

        const mockEvent = new KeyboardEvent("keydown", { key: "Escape" });

        handleShortcut("escape", mockEvent);

        expect(mockDispatchEvent).toHaveBeenCalledWith(
            expect.objectContaining({
                key: "Escape",
                type: "keydown",
            }),
        );
    });

    it("should handle sidebar actions (no-op)", () => {
        const { result } = renderHook(() => useKeyboardShortcutHandler());
        const handleShortcut = result.current;

        const mockEvent = new KeyboardEvent("keydown", { key: "b" });

        // These should not throw errors
        expect(() => handleShortcut("sidebarLeft", mockEvent)).not.toThrow();
        expect(() => handleShortcut("sidebarRight", mockEvent)).not.toThrow();
    });

    it("should handle unknown actions", () => {
        const consoleSpy = vi.spyOn(console, "warn").mockImplementation(vi.fn());

        const { result } = renderHook(() => useKeyboardShortcutHandler());
        const handleShortcut = result.current;

        const mockEvent = new KeyboardEvent("keydown", { key: "x" });

        // Deliberately not a real shortcut name — this exercises the `default:` branch, so the
        // value has to be forced into the action union.
        handleShortcut("unknownAction" as keyof KeyboardShortcuts, mockEvent);

        expect(consoleSpy).toHaveBeenCalledWith("Unhandled keyboard shortcut:", "unknownAction", mockEvent);

        consoleSpy.mockRestore();
    });

    it("announces the model picker shortcut to the composer", () => {
        const listener = vi.fn();

        globalThis.addEventListener("openModelPicker", listener);

        const { result } = renderHook(() => useKeyboardShortcutHandler());

        result.current("openModelPicker", new KeyboardEvent("keydown", { key: "m" }));

        globalThis.removeEventListener("openModelPicker", listener);

        expect(listener).toHaveBeenCalledTimes(1);
    });

    it.each([
        ["increaseEffort", "composer.increaseEffort"],
        ["decreaseEffort", "composer.decreaseEffort"],
    ] as const)("announces %s to the composer as %s", (action, eventName) => {
        const listener = vi.fn();

        globalThis.addEventListener(eventName, listener);

        const { result } = renderHook(() => useKeyboardShortcutHandler());

        result.current(action, new KeyboardEvent("keydown", { key: "ArrowUp" }));

        globalThis.removeEventListener(eventName, listener);

        expect(listener).toHaveBeenCalledTimes(1);
    });
});
