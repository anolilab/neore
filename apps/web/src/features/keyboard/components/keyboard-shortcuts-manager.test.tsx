import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { activeSendAndNextChord } from "../lib/send-and-next-binding";
import { KeyboardShortcutsManager, useKeyboardShortcuts } from "./keyboard-shortcuts-manager";

// Mock the UI state hook that provides keyboard shortcuts
const mockKeyboardShortcuts = {
    audioRecord: "ctrl+shift+r",
    commandPalette: "ctrl+k",
    escape: "escape",
    findInThread: "ctrl+f",
    firstItem: "home",
    focusSearch: "ctrl+shift+f",
    help: "ctrl+/",
    lastItem: "end",
    newChat: "ctrl+n",
    newTemporaryChat: "ctrl+shift+n",
    nextItem: "arrowdown",
    prevItem: "arrowup",
    sidebarLeft: "ctrl+b",
    sidebarRight: "ctrl+shift+b",
};

// The sheet uses the lingui macro, which these tests do not compile; it has its own coverage.
vi.mock("./keyboard-shortcuts-sheet", () => {
    return { default: () => null };
});

vi.mock("@/features/layout/hooks/use-ui-state", () => {
    return {
        useKeyboardShortcuts: () => {
            return {
                keyboardShortcuts: mockKeyboardShortcuts,
                resetKeyboardShortcuts: vi.fn(),
                setKeyboardShortcuts: vi.fn(),
            };
        },
    };
});

// Test component to access context
const TestComponent = () => {
    const { shortcuts } = useKeyboardShortcuts();

    return (
        <div>
            <div data-testid="sidebar-left">{shortcuts.sidebarLeft}</div>
            <div data-testid="sidebar-right">{shortcuts.sidebarRight}</div>
            <div data-testid="new-chat">{shortcuts.newChat}</div>
        </div>
    );
};

describe("KeyboardShortcutsManager", () => {
    it("should provide shortcuts via context", () => {
        render(
            <KeyboardShortcutsManager>
                <TestComponent />
            </KeyboardShortcutsManager>,
        );

        expect(screen.getByTestId("sidebar-left").textContent).toBe("ctrl+b");
        expect(screen.getByTestId("sidebar-right").textContent).toBe("ctrl+shift+b");
        expect(screen.getByTestId("new-chat").textContent).toBe("ctrl+n");
    });

    it("should merge prop overrides with store shortcuts", () => {
        render(
            <KeyboardShortcutsManager shortcuts={{ newChat: "alt+n" }}>
                <TestComponent />
            </KeyboardShortcutsManager>,
        );

        // newChat should be overridden by the prop
        expect(screen.getByTestId("new-chat").textContent).toBe("alt+n");
        // sidebarLeft should still come from the store
        expect(screen.getByTestId("sidebar-left").textContent).toBe("ctrl+b");
    });

    it("should throw error when hook is used outside provider", () => {
        const TestComponentWithError = () => {
            useKeyboardShortcuts();

            return <div>Should not render</div>;
        };

        // React re-reports the render error through console.error before rethrowing it.
        const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

        try {
            expect(() => render(<TestComponentWithError />)).toThrow("useKeyboardShortcuts must be used within KeyboardShortcutsManager");
        } finally {
            consoleError.mockRestore();
        }
    });

    it("should render children", () => {
        render(
            <KeyboardShortcutsManager>
                <div data-testid="child">Hello</div>
            </KeyboardShortcutsManager>,
        );

        expect(screen.getByTestId("child").textContent).toBe("Hello");
    });

    it("leaves a bare-key copy binding to the field it is typed into", () => {
        const onShortcut = vi.fn();

        render(
            <KeyboardShortcutsManager onShortcut={onShortcut} shortcuts={{ copyLastCodeBlock: "x" }}>
                <textarea aria-label="composer" />
            </KeyboardShortcutsManager>,
        );

        const notPrevented = fireEvent.keyDown(screen.getByLabelText("composer"), { code: "KeyX", key: "x" });

        expect(onShortcut).not.toHaveBeenCalled();
        expect(notPrevented).toBe(true);
    });

    it.each([
        ["from the page", "page"],
        ["from the message box", "composer"],
    ] as const)("runs the jump to a waiting chat on Ctrl+J %s", async (_label, from) => {
        const user = userEvent.setup();
        const onShortcut = vi.fn();

        render(
            <KeyboardShortcutsManager onShortcut={onShortcut} shortcuts={{ nextWaitingChat: "ctrl+j" }}>
                <textarea aria-label="composer" />
            </KeyboardShortcutsManager>,
        );

        if (from === "composer") {
            await user.click(screen.getByLabelText("composer"));
        }

        await user.keyboard("{Control>}j{/Control}");

        expect(onShortcut).toHaveBeenCalledExactlyOnceWith("nextWaitingChat", expect.anything());
    });

    it("leaves a plain J, and a bare-key rebinding typed into a field, to the field", async () => {
        const user = userEvent.setup();
        const onShortcut = vi.fn();
        const { rerender } = render(
            <KeyboardShortcutsManager onShortcut={onShortcut} shortcuts={{ nextWaitingChat: "ctrl+j" }}>
                <textarea aria-label="composer" />
            </KeyboardShortcutsManager>,
        );

        await user.type(screen.getByLabelText("composer"), "j");
        rerender(
            <KeyboardShortcutsManager onShortcut={onShortcut} shortcuts={{ nextWaitingChat: "j" }}>
                <textarea aria-label="composer" />
            </KeyboardShortcutsManager>,
        );
        await user.type(screen.getByLabelText("composer"), "j");

        expect(onShortcut).not.toHaveBeenCalled();
        expect((screen.getByLabelText("composer") as HTMLTextAreaElement).value).toBe("jj");
    });

    it.each([
        ["archiveThread", { code: "KeyA", ctrlKey: true, key: "A", shiftKey: true }],
        ["deleteThread", { code: "Backspace", ctrlKey: true, key: "Backspace", shiftKey: true }],
    ] as const)("never runs the %s chord from a text field, though it is a modifier chord", (action, keys) => {
        const onShortcut = vi.fn();

        render(
            <KeyboardShortcutsManager onShortcut={onShortcut} shortcuts={{ archiveThread: "ctrl+shift+a", deleteThread: "ctrl+shift+backspace" }}>
                <textarea aria-label="composer" />
                <div aria-label="editor" contentEditable role="textbox" suppressContentEditableWarning tabIndex={0} />
            </KeyboardShortcutsManager>,
        );

        fireEvent.keyDown(screen.getByLabelText("composer"), keys);
        fireEvent.keyDown(screen.getByLabelText("editor"), keys);

        expect(onShortcut).not.toHaveBeenCalledWith(action, expect.anything());

        // Outside a field the same chord runs.
        fireEvent.keyDown(document.body, keys);

        expect(onShortcut).toHaveBeenCalledWith(action, expect.anything());
    });

    it("still runs a modifier chord copy binding from the composer", () => {
        const onShortcut = vi.fn();

        render(
            <KeyboardShortcutsManager onShortcut={onShortcut} shortcuts={{ copyLastCodeBlock: "ctrl+shift+x" }}>
                <textarea aria-label="composer" />
            </KeyboardShortcutsManager>,
        );

        const notPrevented = fireEvent.keyDown(screen.getByLabelText("composer"), { code: "KeyX", ctrlKey: true, key: "X", shiftKey: true });

        expect(onShortcut).toHaveBeenCalledWith("copyLastCodeBlock", expect.anything());
        expect(notPrevented).toBe(false);
    });

    it("still runs a modifier chord jump binding from the composer", () => {
        const onShortcut = vi.fn();

        render(
            <KeyboardShortcutsManager onShortcut={onShortcut} shortcuts={{ jumpToLastMessage: "ctrl+shift+j" }}>
                <textarea aria-label="composer" />
            </KeyboardShortcutsManager>,
        );

        const notPrevented = fireEvent.keyDown(screen.getByLabelText("composer"), { code: "KeyJ", ctrlKey: true, key: "J", shiftKey: true });

        expect(onShortcut).toHaveBeenCalledWith("jumpToLastMessage", expect.anything());
        expect(notPrevented).toBe(false);
    });

    it("leaves a bare-key jump binding to the field it is typed into", () => {
        const onShortcut = vi.fn();

        render(
            <KeyboardShortcutsManager onShortcut={onShortcut} shortcuts={{ jumpToLastMessage: "j" }}>
                <textarea aria-label="composer" />
            </KeyboardShortcutsManager>,
        );

        const notPrevented = fireEvent.keyDown(screen.getByLabelText("composer"), { code: "KeyJ", key: "j" });

        expect(onShortcut).not.toHaveBeenCalledWith("jumpToLastMessage", expect.anything());
        expect(notPrevented).toBe(true);
    });

    it("opens the model picker from the composer on a modifier chord", () => {
        const onShortcut = vi.fn();

        render(
            <KeyboardShortcutsManager onShortcut={onShortcut} shortcuts={{ openModelPicker: "ctrl+shift+m" }}>
                <textarea aria-label="composer" />
            </KeyboardShortcutsManager>,
        );

        const notPrevented = fireEvent.keyDown(screen.getByLabelText("composer"), { code: "KeyM", ctrlKey: true, key: "M", shiftKey: true });

        expect(onShortcut).toHaveBeenCalledWith("openModelPicker", expect.anything());
        expect(notPrevented).toBe(false);
    });

    it("leaves a bare-key model picker binding to the field it is typed into", () => {
        const onShortcut = vi.fn();

        render(
            <KeyboardShortcutsManager onShortcut={onShortcut} shortcuts={{ openModelPicker: "m" }}>
                <textarea aria-label="composer" />
            </KeyboardShortcutsManager>,
        );

        fireEvent.keyDown(screen.getByLabelText("composer"), { code: "KeyM", key: "m" });

        expect(onShortcut).not.toHaveBeenCalled();
    });

    it("steps the composer effort from the editor on a bound modifier chord", () => {
        const onShortcut = vi.fn();

        render(
            <KeyboardShortcutsManager onShortcut={onShortcut} shortcuts={{ decreaseEffort: "alt+arrowdown", increaseEffort: "alt+arrowup" }}>
                <textarea aria-label="composer" />
            </KeyboardShortcutsManager>,
        );

        const composer = screen.getByLabelText("composer");
        const upNotPrevented = fireEvent.keyDown(composer, { altKey: true, code: "ArrowUp", key: "ArrowUp" });
        const downNotPrevented = fireEvent.keyDown(composer, { altKey: true, code: "ArrowDown", key: "ArrowDown" });

        expect(onShortcut).toHaveBeenCalledWith("increaseEffort", expect.anything());
        expect(onShortcut).toHaveBeenCalledWith("decreaseEffort", expect.anything());
        expect(upNotPrevented).toBe(false);
        expect(downNotPrevented).toBe(false);
    });

    it("runs only the decrease command when both effort commands hold the same chord", () => {
        const onShortcut = vi.fn();

        render(
            <KeyboardShortcutsManager onShortcut={onShortcut} shortcuts={{ decreaseEffort: "alt+arrowdown", increaseEffort: "alt+arrowdown" }}>
                <textarea aria-label="composer" />
            </KeyboardShortcutsManager>,
        );

        fireEvent.keyDown(screen.getByLabelText("composer"), { altKey: true, code: "ArrowDown", key: "ArrowDown" });

        expect(onShortcut).toHaveBeenCalledTimes(1);
        expect(onShortcut).toHaveBeenCalledWith("decreaseEffort", expect.anything());
    });

    it("runs an effort action on a chord the stored send-and-next default also names, since send-and-next stands aside for it", () => {
        const onShortcut = vi.fn();
        const shortcuts = { increaseEffort: "ctrl+enter", sendAndNextThread: "ctrl+enter" };

        // The editor's side of the same rule: with an effort action on the chord, the command is unbound.
        expect(activeSendAndNextChord("ctrl+enter", "enter", shortcuts)).toBeUndefined();

        render(
            <KeyboardShortcutsManager onShortcut={onShortcut} shortcuts={shortcuts}>
                <textarea aria-label="composer" />
            </KeyboardShortcutsManager>,
        );
        fireEvent.keyDown(screen.getByLabelText("composer"), { code: "Enter", ctrlKey: true, key: "Enter" });

        expect(onShortcut).toHaveBeenCalledTimes(1);
        expect(onShortcut).toHaveBeenCalledWith("increaseEffort", expect.anything());
    });

    it("leaves a chord another command already has to that command", () => {
        const onShortcut = vi.fn();

        render(
            <KeyboardShortcutsManager onShortcut={onShortcut} shortcuts={{ increaseEffort: "alt+n", newChat: "alt+n" }}>
                <button aria-label="page" type="button" />
            </KeyboardShortcutsManager>,
        );

        fireEvent.keyDown(screen.getByLabelText("page"), { altKey: true, code: "KeyN", key: "n" });

        expect(onShortcut).toHaveBeenCalledTimes(1);
        expect(onShortcut).toHaveBeenCalledWith("newChat", expect.anything());
    });

    it("leaves the arrow chords to the editor while the effort commands are unbound", () => {
        const onShortcut = vi.fn();

        render(
            <KeyboardShortcutsManager onShortcut={onShortcut}>
                <textarea aria-label="composer" />
            </KeyboardShortcutsManager>,
        );

        const composer = screen.getByLabelText("composer");

        fireEvent.keyDown(composer, { altKey: true, code: "ArrowUp", key: "ArrowUp" });
        fireEvent.keyDown(composer, { altKey: true, code: "ArrowDown", key: "ArrowDown" });

        expect(onShortcut).not.toHaveBeenCalledWith("increaseEffort", expect.anything());
        expect(onShortcut).not.toHaveBeenCalledWith("decreaseEffort", expect.anything());
    });

    it("leaves a bare-key effort binding to a focused select, and still takes its modifier chord", () => {
        const onShortcut = vi.fn();

        render(
            <KeyboardShortcutsManager onShortcut={onShortcut} shortcuts={{ decreaseEffort: "alt+j", increaseEffort: "j" }}>
                <select aria-label="language">
                    <option>Japanese</option>
                </select>
            </KeyboardShortcutsManager>,
        );

        const select = screen.getByLabelText("language");

        fireEvent.keyDown(select, { code: "KeyJ", key: "j" });

        expect(onShortcut).not.toHaveBeenCalled();

        fireEvent.keyDown(select, { altKey: true, code: "KeyJ", key: "j" });

        expect(onShortcut).toHaveBeenCalledWith("decreaseEffort", expect.anything());
    });

    describe("a recorded Control chord for the effort commands", () => {
        const pressChord = (modifier: "ctrlKey" | "metaKey") => {
            const onShortcut = vi.fn();

            const { unmount } = render(
                <KeyboardShortcutsManager onShortcut={onShortcut} shortcuts={{ increaseEffort: "ctrl+arrowup" }}>
                    <textarea aria-label="composer" />
                </KeyboardShortcutsManager>,
            );

            fireEvent.keyDown(screen.getByLabelText("composer"), { code: "ArrowUp", key: "ArrowUp", [modifier]: true });
            unmount();

            return onShortcut;
        };

        afterEach(() => {
            vi.restoreAllMocks();
        });

        it("fires on Command and on Control on a Mac", () => {
            vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");

            expect(pressChord("metaKey")).toHaveBeenCalledWith("increaseEffort", expect.anything());
            expect(pressChord("ctrlKey")).toHaveBeenCalledWith("increaseEffort", expect.anything());
        });

        it("does not run both commands when a Control chord and its Command twin are bound on a Mac", () => {
            vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");

            const onShortcut = vi.fn();

            render(
                <KeyboardShortcutsManager onShortcut={onShortcut} shortcuts={{ decreaseEffort: "ctrl+arrowdown", increaseEffort: "cmd+arrowdown" }}>
                    <textarea aria-label="composer" />
                </KeyboardShortcutsManager>,
            );

            fireEvent.keyDown(screen.getByLabelText("composer"), { code: "ArrowDown", key: "ArrowDown", metaKey: true });

            expect(onShortcut).toHaveBeenCalledTimes(1);
            expect(onShortcut).toHaveBeenCalledWith("decreaseEffort", expect.anything());
        });

        it("fires on Control, not on Command, elsewhere", () => {
            vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
            vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Windows NT 10.0)");

            expect(pressChord("ctrlKey")).toHaveBeenCalledWith("increaseEffort", expect.anything());
            expect(pressChord("metaKey")).not.toHaveBeenCalled();
        });
    });
});

describe("Escape", () => {
    it("is left to a dialog that covers the page, and taken elsewhere", async () => {
        const user = userEvent.setup();
        const onShortcut = vi.fn();
        const cancelled: boolean[] = [];
        const record = (event: KeyboardEvent) => {
            cancelled.push(event.defaultPrevented);
        };

        render(
            <KeyboardShortcutsManager onShortcut={onShortcut}>
                <div aria-label="Document" aria-modal="true" role="dialog">
                    <button type="button">Inside</button>
                </div>
                <button type="button">Outside</button>
            </KeyboardShortcutsManager>,
        );
        globalThis.addEventListener("keydown", record);

        screen.getByText("Inside").focus();
        await user.keyboard("{Escape}");

        expect(onShortcut).not.toHaveBeenCalled();

        screen.getByText("Outside").focus();
        await user.keyboard("{Escape}");

        expect(onShortcut).toHaveBeenCalledWith("escape", expect.anything());
        // Cancelled for the page only.
        expect(cancelled).toStrictEqual([false, true]);

        globalThis.removeEventListener("keydown", record);
    });
});

describe("F6 between screen areas", () => {
    const mounted: HTMLElement[] = [];

    // jsdom has no layout: an area counts as shown only once it has a box.
    const shownArea = (role?: string): HTMLElement => {
        const element = document.createElement("section");

        element.dataset.focusArea = "";
        element.tabIndex = 0;

        if (role) {
            element.setAttribute("role", role);
            element.setAttribute("aria-modal", "true");
        }

        Object.assign(element, {
            getBoundingClientRect: () => {
                return { bottom: 10, height: 10, left: 0, right: 10, top: 0, width: 10 };
            },
            getClientRects: () => [{}],
        });
        document.body.appendChild(element);
        mounted.push(element);

        return element;
    };

    afterEach(() => {
        for (const element of mounted) {
            element.remove();
        }

        mounted.length = 0;
    });

    it("moves focus and cancels the key when another area can take it", () => {
        const first = shownArea();
        const second = shownArea();

        render(
            <KeyboardShortcutsManager>
                <span />
            </KeyboardShortcutsManager>,
        );
        first.focus();

        // fireEvent returns false when the handler cancelled the key.
        expect(fireEvent.keyDown(first, { code: "F6", key: "F6" })).toBe(false);
        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this asserts
        expect(document.activeElement).toBe(second);
    });

    it("leaves F6 to the browser when the only area already holds the focus", () => {
        const only = shownArea();

        render(
            <KeyboardShortcutsManager>
                <span />
            </KeyboardShortcutsManager>,
        );
        only.focus();

        expect(fireEvent.keyDown(only, { code: "F6", key: "F6" })).toBe(true);
        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this asserts
        expect(document.activeElement).toBe(only);
    });

    it("leaves F6 to the browser when the mobile sidebar sheet is the only area and holds the focus", () => {
        const sheet = shownArea("dialog");

        render(
            <KeyboardShortcutsManager>
                <span />
            </KeyboardShortcutsManager>,
        );
        sheet.focus();

        expect(fireEvent.keyDown(sheet, { code: "F6", key: "F6" })).toBe(true);
        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this asserts
        expect(document.activeElement).toBe(sheet);
    });
});
