/**
 * Focus Search against the real search field, driven by a real keydown through the keyboard
 * manager, so a selector that matches nothing fails here.
 */

import { fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import SearchBar from "@/features/chat/thread-list/search-bar";
import { useThreadListUIStore } from "@/features/chat/thread-list/stores/thread-list-ui-store";
import { KeyboardShortcutsManager } from "@/features/keyboard/components/keyboard-shortcuts-manager";

import useKeyboardShortcutHandler from "./use-keyboard-shortcut-handler";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
// The sheet uses the lingui macro, which these tests do not compile; it has its own coverage.
vi.mock("../components/keyboard-shortcuts-sheet", () => {
    return { default: () => null };
});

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

vi.mock("@tanstack/react-router", () => {
    return {
        useNavigate: () => vi.fn(),
    };
});

const Shortcuts = ({ children }: { children?: ReactNode }) => {
    const onShortcut = useKeyboardShortcutHandler();

    return (
        <KeyboardShortcutsManager onShortcut={onShortcut} shortcuts={{ findInThread: "ctrl+shift+9", focusSearch: "ctrl+f" }}>
            {children}
        </KeyboardShortcutsManager>
    );
};

const NO_RECENT = { onClear: () => {}, onPick: () => {}, onRemove: () => {}, onSubmit: () => {}, searches: [] };

/** The shell's field, wired to the thread list's store as the top bar wires it. */
const BarField = () => {
    const searchQuery = useThreadListUIStore((state) => state.searchQuery);
    const setSearchQuery = useThreadListUIStore((state) => state.setSearchQuery);

    return <SearchBar onSearchQueryChange={setSearchQuery} recent={NO_RECENT} searchQuery={searchQuery} searchType="threads" />;
};

const SEARCH_PLACEHOLDER = "Search chats";

const pressFocusSearch = (target: Element = document.body): boolean => fireEvent.keyDown(target, { code: "KeyF", ctrlKey: true, key: "f" });

// jsdom has no layout, so nothing has a client rect; the focus-handoff helpers ask whether a control is drawn (`thread-search-target.ts`).
Object.defineProperty(Element.prototype, "getClientRects", { configurable: true, value: () => [{}] });

describe("Focus Search shortcut", () => {
    beforeEach(() => {
        useThreadListUIStore.getState().reset();
    });

    it("focuses the search field, which is always there, and takes the keystroke from the browser's find", () => {
        render(
            <Shortcuts>
                <BarField />
                <button type="button">elsewhere</button>
            </Shortcuts>,
        );

        screen.getByRole("button", { name: "elsewhere" }).focus();

        const notPrevented = pressFocusSearch();

        // eslint-disable-next-line testing-library/no-node-access -- Testing Library has no focus query
        expect(document.activeElement).toBe(screen.getByPlaceholderText(SEARCH_PLACEHOLDER));
        expect(notPrevented).toBe(false);
    });

    it("selects what the field holds, so the next key replaces it", () => {
        useThreadListUIStore.getState().setSearchQuery("budget");
        render(
            <Shortcuts>
                <BarField />
            </Shortcuts>,
        );

        pressFocusSearch();

        const input = screen.getByPlaceholderText<HTMLInputElement>(SEARCH_PLACEHOLDER);

        expect([input.selectionStart, input.selectionEnd]).toEqual([0, 6]);
    });

    it("reaches the field while the thread list is folded away, as the field is not part of it", () => {
        render(
            <Shortcuts>
                <BarField />
                <div data-slot="sidebar" data-state="collapsed" />
            </Shortcuts>,
        );

        expect(pressFocusSearch()).toBe(false);
    });

    it("leaves the keystroke to the browser's find when the page has no thread search", () => {
        render(
            <Shortcuts>
                <button type="button">elsewhere</button>
            </Shortcuts>,
        );

        const notPrevented = pressFocusSearch();

        expect(notPrevented).toBe(true);
    });
});
