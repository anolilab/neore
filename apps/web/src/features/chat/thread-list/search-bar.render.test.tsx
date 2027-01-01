// @vitest-environment jsdom

/**
 * The shell's search field: its input and its clear button have no visible text, so each needs an accessible name of its own
 * (the placeholder is only a hint), and the field is the one `data-search-input` the Focus Search shortcut finds.
 */
// eslint-disable-next-line testing-library/no-manual-cleanup -- vitest runs without globals, so nothing else cleans up between tests
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { FC } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                t: (strings: TemplateStringsArray | string, ...values: unknown[]) =>
                    typeof strings === "string" ? strings : String.raw({ raw: strings }, ...values),
            };
        },
    };
});

const account = vi.hoisted(() => {
    return { impersonating: false, userId: "alice" };
});

vi.mock("./hooks/use-thread-list-cache", () => {
    return { useCacheUserId: () => account.userId };
});

const tokens = vi.hoisted(() => {
    return { listeners: new Set<() => void>(), subject: "alice" };
});

vi.mock("@/lib/lunora/crpc", () => {
    const client = {
        getAuthToken: () => `h.${btoa(JSON.stringify({ sub: tokens.subject }))}.s`,
        onAuthTokenChange: (listener: () => void) => {
            tokens.listeners.add(listener);

            return () => tokens.listeners.delete(listener);
        },
    };

    return { useCRPCClient: () => client };
});

vi.mock("@/features/admin/hooks/use-is-impersonating", () => {
    return { useImpersonating: () => account.impersonating };
});

const { default: SearchBar } = await import("./search-bar");
const { default: useRecentSearches } = await import("./hooks/use-recent-searches");
const { recordSearch } = await import("./lib/recent-searches");
const { dropStoredDrafts } = await import("@/features/chat/split/composer-drafts");
const { useThreadListUIStore } = await import("./stores/thread-list-ui-store");

const baseProps = {
    onSearchQueryChange: () => {},
    recent: { onClear: () => {}, onRemove: () => {}, onSubmit: () => {}, searches: [] },
    searchQuery: "report",
};

describe("SearchBar", () => {
    it("labels the input and the clear button", () => {
        render(<SearchBar {...baseProps} />);

        expect(screen.getByRole("combobox", { name: "Search chats and messages" })).toBeTruthy();
        expect(screen.getByRole("button", { name: "Clear search" })).toBeTruthy();
    });

    it("names what the Shared view searches", () => {
        render(<SearchBar {...baseProps} isShared />);

        expect(screen.getByRole("combobox", { name: "Search shared chats by title or owner" }).getAttribute("placeholder")).toBe("Search shared chats...");
    });

    it("asks for chats in the field and marks it for the Focus Search shortcut", () => {
        render(<SearchBar {...baseProps} searchQuery="" />);

        const input = screen.getByRole("combobox");

        expect(input.getAttribute("placeholder")).toBe("Search chats and messages");
        expect(Object.hasOwn(input.dataset, "searchInput")).toBe(true);
    });

    it("shows the shortcut hint while the field is empty, and the clear button instead once something is typed", () => {
        const { rerender } = render(<SearchBar {...baseProps} hint="Ctrl Shift F" searchQuery="" />);

        expect(screen.getByText("Ctrl Shift F")).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Clear search" })).toBeNull();

        rerender(<SearchBar {...baseProps} hint="Ctrl Shift F" />);

        expect(screen.queryByText("Ctrl Shift F")).toBeNull();
        expect(screen.getByRole("button", { name: "Clear search" })).toBeTruthy();
    });

    it("types into the change handler and clears through it", async () => {
        const user = userEvent.setup();

        const onSearchQueryChange = vi.fn();

        render(<SearchBar {...baseProps} onSearchQueryChange={onSearchQueryChange} />);

        // The field is controlled by a prop that never moves here, so each key would report one letter and clearing would not stick: paste over the selected text reports the whole of it.
        await user.tripleClick(screen.getByRole("combobox"));
        await user.paste("budget");

        expect(onSearchQueryChange).toHaveBeenCalledWith("budget");

        await user.click(screen.getByRole("button", { name: "Clear search" }));

        expect(onSearchQueryChange).toHaveBeenCalledWith("");
    });

    it("puts the focus back in the field it cleared, since the clear button leaves with the query", async () => {
        const user = userEvent.setup();

        render(<SearchBar {...baseProps} />);

        const clear = screen.getByRole("button", { name: "Clear search" });

        clear.focus();
        await user.click(clear);

        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
        expect(document.activeElement).toBe(screen.getByRole("combobox"));
    });

    it("sets a phone sheet's field at 16px, so a focus does not zoom the page", () => {
        render(<SearchBar {...baseProps} size="sheet" />);

        expect(screen.getByRole("combobox").className).toContain("text-base");
    });

    it("goes into the results with the down arrow and with Enter", async () => {
        const onEnterResults = vi.fn();

        render(<SearchBar {...baseProps} onEnterResults={onEnterResults} />);
        await userEvent.click(screen.getByRole("combobox"));
        await userEvent.keyboard("{ArrowDown}{Enter}");

        expect(onEnterResults).toHaveBeenCalledTimes(2);
    });

    it("clears with Escape and goes back to where the person was", async () => {
        const onSearchQueryChange = vi.fn();

        render(
            <>
                <button type="button">Before</button>
                <SearchBar {...baseProps} onSearchQueryChange={onSearchQueryChange} />
            </>,
        );
        act(() => {
            screen.getByRole("button", { name: "Before" }).focus();
        });
        act(() => {
            screen.getByRole("combobox").focus();
        });
        await userEvent.keyboard("{Escape}");

        expect(onSearchQueryChange).toHaveBeenCalledWith("");
        // eslint-disable-next-line testing-library/no-node-access -- where the focus is
        expect(document.activeElement).toBe(screen.getByRole("button", { name: "Before" }));
    });
});

const ALICE_KEY = "neore-recent-searches:alice";

/** The field as the shell mounts it: on the thread list's own query, with the account's stored searches. */
const Shell: FC<{ isShared?: boolean; size?: "bar" | "sheet" }> = ({ isShared = false, size = "bar" }) => {
    const { searchQuery, setSearchQuery } = useThreadListUIStore();
    const recent = useRecentSearches();

    return (
        <>
            <SearchBar isShared={isShared} onSearchQueryChange={setSearchQuery} recent={recent} searchQuery={searchQuery} size={size} />
            <button type="button">Elsewhere</button>
        </>
    );
};

const store = (key: string, searches: { query: string; type: string }[]) => {
    localStorage.setItem(key, JSON.stringify(searches));
};

const field = () => screen.getByRole("combobox");
/** Presses a key where the focus is, which these tests keep in the field. */
const press = async (key: string) => {
    await userEvent.keyboard(`{${key}}`);
};
const offered = () => screen.queryAllByRole("option").map((option) => option.textContent);
/** What `aria-activedescendant` names, which is what a screen reader reads out while the focus stays in the field. */
const activeText = () => {
    const id = field().getAttribute("aria-activedescendant");

    return screen.queryAllByRole("option").find((option) => option.id === id)?.textContent;
};

describe("SearchBar on the way back", () => {
    afterEach(cleanup);

    it("still knows where the person was after the field was cleared with its button", async () => {
        const user = userEvent.setup();

        useThreadListUIStore.getState().reset();
        render(
            <>
                <button type="button">Before</button>
                <Shell />
            </>,
        );
        act(() => {
            screen.getByRole("button", { name: "Before" }).focus();
        });
        await user.click(field());
        await user.keyboard("report");
        await user.click(screen.getByRole("button", { name: "Clear search" }));
        await user.keyboard("budget{Escape}");

        expect(field().getAttribute("value")).toBe("");
        // eslint-disable-next-line testing-library/no-node-access -- where the focus is
        expect(document.activeElement).toBe(screen.getByRole("button", { name: "Before" }));
    });
});

describe("SearchBar recent searches", () => {
    beforeEach(() => {
        account.impersonating = false;
        account.userId = "alice";
        localStorage.clear();
        useThreadListUIStore.getState().reset();
        Element.prototype.scrollIntoView = vi.fn();
        store(ALICE_KEY, [
            { query: "budget", type: "threads" },
            { query: "invoice", type: "messages" },
            { query: "launch", type: "threads" },
        ]);
    });

    afterEach(cleanup);

    it("offers them while the focused field is empty, and not once something is typed", async () => {
        const user = userEvent.setup();

        render(<Shell />);

        expect(field().getAttribute("aria-expanded")).toBe("false");

        act(() => {
            field().focus();
        });

        const list = screen.getByRole("listbox", { name: "Recent searches" });

        expect(field().getAttribute("aria-expanded")).toBe("true");
        expect(field().getAttribute("aria-controls")).toBe(list.id);
        expect(offered()).toStrictEqual(["budget", "invoice", "launch"]);

        await user.clear(field());
        await user.type(field(), "b");

        expect(screen.queryByRole("listbox")).toBeNull();
    });

    it("runs the picked search again", async () => {
        render(<Shell />);
        act(() => {
            field().focus();
        });
        await press("ArrowDown");
        await press("ArrowDown");

        expect(activeText()).toBe("invoice");

        await press("Enter");

        expect(useThreadListUIStore.getState().searchQuery).toBe("invoice");
        expect(screen.queryByRole("listbox")).toBeNull();
    });

    it("wraps at both ends and opens again on an arrow after Escape closed it", async () => {
        render(<Shell />);
        act(() => {
            field().focus();
        });
        await press("Escape");

        expect(screen.queryByRole("listbox")).toBeNull();

        await press("ArrowUp");

        expect(activeText()).toBe("launch");

        await press("ArrowDown");

        expect(activeText()).toBe("budget");
    });

    it("removes the selected one with Delete, says so, and selects the next", async () => {
        render(<Shell />);
        act(() => {
            field().focus();
        });
        await press("ArrowDown");
        await press("Delete");

        expect(offered()).toStrictEqual(["invoice", "launch"]);
        expect(activeText()).toBe("invoice");
        expect(screen.getByRole("status").textContent).toBe('Removed "budget"');
        // Without a selection the key has nothing to act on.
        act(() => {
            field().blur();
        });
        act(() => {
            field().focus();
        });
        await press("Delete");

        expect(offered()).toHaveLength(2);

        await press("ArrowDown");
        // repo-rule-disable-next-line fire-event-for-user-input -- user-event sends a first press before a held key repeats
        fireEvent.keyDown(field(), { key: "Backspace", repeat: true });

        expect(offered()).toHaveLength(2);
    });

    it("removes one with its button and clears all, keeping the focus in the field", async () => {
        const user = userEvent.setup();

        render(<Shell />);
        act(() => field().focus());
        await press("ArrowUp");
        await user.click(screen.getByRole("button", { name: 'Remove "invoice" from recent searches' }));

        expect(offered()).toStrictEqual(["budget", "launch"]);
        // The row went from above the selected one, which stays selected.
        expect(activeText()).toBe("launch");

        const clear = screen.getByRole("button", { name: "Clear all" });

        act(() => clear.focus());

        // The focus moved within the widget, so the list is still there to act on.
        expect(screen.getByRole("listbox")).toBeTruthy();

        await user.click(clear);

        expect(screen.queryByRole("listbox")).toBeNull();
        expect(screen.getByRole("status").textContent).toBe("Recent searches cleared");
        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
        expect(document.activeElement).toBe(field());
    });

    it("closes as the focus leaves", () => {
        render(<Shell />);
        act(() => field().focus());

        expect(screen.getByRole("listbox")).toBeTruthy();

        act(() => screen.getByRole("button", { name: "Elsewhere" }).focus());

        expect(screen.queryByRole("listbox")).toBeNull();
    });

    it("keeps a submitted search, not a typed one, and no Enter that only confirms composed text", async () => {
        const user = userEvent.setup();

        render(<Shell />);
        act(() => {
            field().focus();
        });
        await user.clear(field());
        await user.type(field(), "roadmap");

        expect(localStorage.getItem(ALICE_KEY)).not.toContain("roadmap");

        // repo-rule-disable-next-line fire-event-for-user-input -- user-event cannot compose text
        fireEvent.keyDown(field(), { isComposing: true, key: "Enter" });
        // Safari's, which ends the composition first.
        // repo-rule-disable-next-line fire-event-for-user-input -- user-event cannot compose text
        fireEvent.keyDown(field(), { key: "Enter", keyCode: 229 });

        expect(localStorage.getItem(ALICE_KEY)).not.toContain("roadmap");

        await press("Enter");
        await user.clear(field());

        expect(offered()[0]).toBe("roadmap");
    });

    it("offers one search once that was kept for titles and for messages, whatever its case, and forgets both with it", async () => {
        store(ALICE_KEY, [
            { query: "budget", type: "messages" },
            { query: "launch", type: "threads" },
            { query: "Budget", type: "threads" },
        ]);
        render(<Shell />);
        act(() => {
            field().focus();
        });

        expect(offered()).toStrictEqual(["budget", "launch"]);

        await press("ArrowDown");
        await press("Delete");

        expect(JSON.parse(localStorage.getItem(ALICE_KEY) ?? "")).toStrictEqual([{ query: "launch", type: "threads" }]);
    });

    it("waits for a tap in the phone sheet, which can focus the field by itself as it opens", async () => {
        const user = userEvent.setup();

        render(<Shell size="sheet" />);
        act(() => {
            field().focus();
        });

        expect(screen.queryByRole("listbox")).toBeNull();

        await user.click(field());

        expect(screen.getByRole("listbox")).toBeTruthy();

        // A phone has no Escape: a second tap closes it, and so does a tap on something that takes no focus.
        await user.click(field());

        expect(screen.queryByRole("listbox")).toBeNull();

        await user.click(field());
        fireEvent.pointerDown(document.body);

        expect(screen.queryByRole("listbox")).toBeNull();
    });

    it("shows an account only its own searches, and an admin acting as it none", () => {
        account.userId = "bob";
        render(<Shell />);
        act(() => {
            field().focus();
        });

        expect(screen.queryByRole("listbox")).toBeNull();

        cleanup();
        account.userId = "alice";
        account.impersonating = true;
        render(<Shell />);
        act(() => {
            field().focus();
        });

        expect(screen.queryByRole("listbox")).toBeNull();
    });

    it("keeps nothing more for an account that signed out in any tab, until it signs in again", () => {
        render(<Shell />);
        // Every sign-out path goes through this; another tab's leaves the same marker.
        dropStoredDrafts("alice");
        useThreadListUIStore.getState().setSearchQuery("late");
        recordSearch(useThreadListUIStore.getState().searchQuery);

        expect(localStorage.getItem(ALICE_KEY)).toBeNull();

        // Someone else's token is not Alice signing in again.
        for (const subject of ["bob", "alice"]) {
            tokens.subject = subject;

            for (const listener of tokens.listeners) {
                listener();
            }

            recordSearch(useThreadListUIStore.getState().searchQuery);

            expect(localStorage.getItem(ALICE_KEY)?.includes("late") ?? false).toBe(subject === "alice");
        }
    });

    it("starts the next account with an empty field and no list but its own", async () => {
        const user = userEvent.setup();

        const { rerender } = render(<Shell />);

        await user.clear(field());
        await user.type(field(), "salary dispute");
        account.userId = "bob";
        rerender(<Shell />);
        recordSearch(useThreadListUIStore.getState().searchQuery);

        expect(useThreadListUIStore.getState().searchQuery).toBe("");
        expect(localStorage.getItem("neore-recent-searches:bob")).toBeNull();
        expect(localStorage.getItem(ALICE_KEY)).toBeNull();
    });
});
