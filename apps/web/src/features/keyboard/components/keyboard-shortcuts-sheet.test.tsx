import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useThreadListUIStore } from "@/features/chat/thread-list/stores/thread-list-ui-store";
import { defaultKeyboardShortcuts, useUIStateStore } from "@/features/layout/stores/ui-state-store";

import KeyboardShortcutsSheet from "./keyboard-shortcuts-sheet";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    return {
        Trans: ({ children }: { children: ReactNode }) => children,
        useLingui: () => {
            return {
                i18n: { _: (descriptor: { id: string }) => descriptor.id, locale: "en" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});

vi.mock("@/components/settings/settings-link", () => {
    return { default: ({ children }: { children: ReactNode }) => children };
});

const renderSheet = (sendBehavior: "enter" | "shiftEnter", sendAndNextThread: string) => {
    act(() => {
        useUIStateStore.setState({ preferences: { ...useUIStateStore.getState().preferences, sendBehavior } });
        useThreadListUIStore.setState({ showKeyboardHelp: true });
    });

    return render(<KeyboardShortcutsSheet shortcuts={{ ...defaultKeyboardShortcuts, sendAndNextThread }} />);
};

describe("KeyboardShortcutsSheet composer send rows", () => {
    beforeEach(() => {
        // The scroll area under the list needs a constructible observer; the setup's mock is an arrow function.
        vi.stubGlobal(
            "ResizeObserver",
            class {
                disconnect = vi.fn();

                observe = vi.fn();

                unobserve = vi.fn();
            },
        );
        Object.defineProperty(navigator, "platform", { configurable: true, value: "Linux x86_64" });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        act(() => {
            useThreadListUIStore.setState({ showKeyboardHelp: false });
        });
    });

    it("shows one row, not two send actions, while Cmd/Ctrl+Enter is both the any-mode send and the command's chord", () => {
        renderSheet("enter", "cmd+enter");

        expect(screen.getByText("Send message")).toBeTruthy();
        expect(screen.getByText("Send from any mode (in a chat: Send and open next chat)")).toBeTruthy();
        expect(screen.queryByText("Send from any mode")).toBeNull();
        expect(screen.queryByText("Send and open next chat")).toBeNull();
    });

    it("finds the merged row by the command's name, since the row stands for the command", () => {
        renderSheet("enter", "cmd+enter");
        fireEvent.change(screen.getByRole("searchbox", { name: "Filter shortcuts" }), { target: { value: "open next" } });

        expect(screen.getByText("Send from any mode (in a chat: Send and open next chat)")).toBeTruthy();
        expect(screen.queryByText("Send message")).toBeNull();
    });

    it("lists the command as its own row only on a key the any-mode send does not use", () => {
        renderSheet("enter", "alt+enter");

        expect(screen.getByText("Send from any mode")).toBeTruthy();
        expect(screen.getByText("Send and open next chat")).toBeTruthy();
    });

    it("lists no command row where the send mode leaves its Cmd/Ctrl+Enter default unbound", () => {
        renderSheet("shiftEnter", "cmd+enter");

        expect(screen.getByText("Send from any mode")).toBeTruthy();
        expect(screen.queryByText("Send and open next chat")).toBeNull();
        expect(screen.queryByText("Send from any mode (in a chat: Send and open next chat)")).toBeNull();
    });

    it("keeps every send row when the command's chord takes none of their keys", () => {
        renderSheet("shiftEnter", "alt+enter");

        expect(screen.getByText("Send message")).toBeTruthy();
        expect(screen.getByText("New line in message")).toBeTruthy();
        expect(screen.getByText("Send from any mode")).toBeTruthy();
    });

    it("keeps the send and new-line rows for a chord the command refuses, since the editor ignores it", () => {
        renderSheet("shiftEnter", "enter");

        expect(screen.getByText("New line in message")).toBeTruthy();
        expect(screen.getByText("Send message")).toBeTruthy();
        // A bare Enter would send as it is typed: the command stays unbound and has no row.
        expect(screen.queryByText("Send and open next chat")).toBeNull();
    });
});

describe("KeyboardShortcutsSheet diff review keys", () => {
    it("lists them in a group whose name says where they work", () => {
        renderSheet("enter", "");

        const group = screen.getByRole("region", { name: "Diff review (focus in the files)" });

        expect(within(group).getByText("Next change")).toBeTruthy();
        expect(within(group).getAllByText("J")).toBeTruthy();
    });
});
