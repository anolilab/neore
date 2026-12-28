// @vitest-environment jsdom

/** The dock: "New chat", the filter menu and "Add project" keep the names the old header buttons had; the search field is not here. */
// eslint-disable-next-line testing-library/no-manual-cleanup -- vitest runs without globals, so nothing else cleans up between tests
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const navigate = vi.hoisted(() => vi.fn());
const sharedView = vi.hoisted(() => {
    return { isShared: false };
});
const viewport = vi.hoisted(() => {
    return { isMobile: false };
});

vi.mock("@lingui/react/macro", () => {
    const t = (strings: TemplateStringsArray | string, ...values: unknown[]) =>
        typeof strings === "string" ? strings : String.raw({ raw: strings }, ...values);

    return {
        useLingui: () => {
            return { i18n: { _: (value: string) => value }, t };
        },
    };
});

vi.mock("@tanstack/react-router", () => {
    return { useNavigate: () => navigate };
});

vi.mock("@/lib/native/bridge", () => {
    return { getAddProjectBridge: () => undefined };
});

// The dialog stands in as a marker that shows while the dock holds it open.
vi.mock("@/features/chat/group/create-group-chat-button", () => {
    return { default: ({ open }: { open?: boolean }) => (open ? <div role="dialog">New group chat dialog</div> : null) };
});

vi.mock("@/features/chat/tags/thread-categories", () => {
    return { THREAD_CATEGORY_LABELS: { coding: "Coding" } };
});

// Which side the sidebar is on: the Shared view has nothing to select.
vi.mock("@/features/chat/shared/use-shared-threads", () => {
    return { useSharedView: () => sharedView };
});

vi.mock("@/features/chat/tags/use-thread-tags", () => {
    return { useThreadTags: () => [] };
});

// The submenu's choices read the paired computers; here only the choice made matters.
vi.mock("./runner-filter-items", () => {
    return {
        default: ({ onSelect }: { onSelect: (runner: string) => void }) => (
            <button onClick={() => onSelect("laptop")} type="button">
                Laptop
            </button>
        ),
    };
});

const SECTIONS_GROUP = /^Chat sections/u;
const SEARCH_BUTTON = /^Search (threads|messages|shared chats)/u;
const KEYBOARD_SHORTCUTS_NAME = /Keyboard shortcuts/u;

const { default: ThreadListDock } = await import("./thread-list-dock");
const { useThreadListUIStore } = await import("./stores/thread-list-ui-store");

describe("ThreadListDock", () => {
    beforeEach(() => {
        sharedView.isShared = false;
        viewport.isMobile = false;
        localStorage.clear();
        useThreadListUIStore.getState().reset();
        // The dock leaves "New chat" to the sheet's header on a phone: it reads the viewport.
        vi.stubGlobal("matchMedia", (query: string) => {
            return {
                addEventListener: vi.fn(),
                addListener: vi.fn(),
                matches: viewport.isMobile,
                media: query,
                removeEventListener: vi.fn(),
                removeListener: vi.fn(),
            };
        });
        // An open menu positions itself with a ResizeObserver, which it constructs.
        vi.stubGlobal(
            "ResizeObserver",
            class {
                disconnect = vi.fn();

                observe = vi.fn();

                unobserve = vi.fn();
            },
        );
    });

    afterEach(() => {
        cleanup();
        navigate.mockClear();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it.each(["Search filters", "Add project", "New chat"])("names the %s button", (name) => {
        render(<ThreadListDock />);

        expect(screen.getByRole("button", { name })).toBeTruthy();
    });

    it("holds no search field and no search button: the search is the top bar's", () => {
        render(<ThreadListDock />);

        expect(screen.queryByRole("textbox")).toBeNull();
        expect(screen.queryByRole("button", { name: SEARCH_BUTTON })).toBeNull();
    });

    it("labels New chat with its name, so it is no icon to guess at, and marks it for the focus handoff", () => {
        render(<ThreadListDock />);

        const button = screen.getByRole("button", { name: "New chat" });

        expect(button.textContent).toBe("New chat");
        expect(Object.hasOwn(button.dataset, "newThread")).toBe(true);
    });

    it("holds the section bar alone on a phone: New chat, the filter menu and Add project are the sheet's header's", () => {
        viewport.isMobile = true;
        render(<ThreadListDock />);

        expect(screen.getByRole("group", { name: SECTIONS_GROUP })).toBeTruthy();

        for (const name of ["New chat", "Search filters", "Add project"]) {
            expect(screen.queryByRole("button", { name })).toBeNull();
        }
    });

    it("hides the section bar while a query is typed in the top bar, as a search looks through every thread", () => {
        render(<ThreadListDock />);

        expect(screen.getByRole("group", { name: "Chat sections (shift-click to show several)" })).toBeTruthy();

        act(() => {
            useThreadListUIStore.getState().setSearchQuery("budget");
        });

        expect(screen.queryByRole("group", { name: "Chat sections (shift-click to show several)" })).toBeNull();
    });

    it("opens the add project dialog and goes to a new thread", async () => {
        const user = userEvent.setup();

        render(<ThreadListDock />);

        await user.click(screen.getByRole("button", { name: "Add project" }));

        expect(useThreadListUIStore.getState().showProjectFormDialog).toBe(true);

        await user.click(screen.getByRole("button", { name: "New chat" }));

        expect(navigate).toHaveBeenCalledWith({ search: {}, to: "/chat" });
    });

    it("shows the thread sections in the Shared view too, as they are the way back from it", () => {
        const { unmount } = render(<ThreadListDock />);

        expect(screen.getByRole("group", { name: SECTIONS_GROUP })).toBeTruthy();
        unmount();

        sharedView.isShared = true;
        render(<ThreadListDock />);

        expect(screen.getByRole("group", { name: SECTIONS_GROUP })).toBeTruthy();
    });

    describe("its filter menu", () => {
        const openMenu = async () => {
            const user = userEvent.setup();

            render(<ThreadListDock />);
            await user.click(screen.getByRole("button", { name: "Search filters" }));
            await screen.findByRole("menu");

            return user;
        };

        it("holds the filters and the list-wide actions, and no search type: that switch is in the top bar", async () => {
            await openMenu();

            expect(screen.queryByRole("menuitemradio", { name: "Chats" })).toBeNull();
            expect(screen.queryByRole("menuitemradio", { name: "Messages" })).toBeNull();

            for (const name of ["Category", "Runs on", "Tags", "New group chat", "Select multiple chats", "Keyboard shortcuts"]) {
                expect(screen.getByRole("menuitem", { name: new RegExp(name, "u") })).toBeTruthy();
            }
        });

        it("offers no bulk selection in the Shared view, whose rows cannot be selected", async () => {
            sharedView.isShared = true;
            await openMenu();

            expect(screen.queryByRole("menuitem", { name: "Select multiple chats" })).toBeNull();
            expect(screen.getByRole("menuitem", { name: "New group chat" }).textContent).toBe("New group chat");
        });

        it("offers only what acts on the Shared view: no category, computer or tag filters", async () => {
            sharedView.isShared = true;
            await openMenu();

            expect(screen.queryByRole("menuitem", { name: "Category" })).toBeNull();
            expect(screen.queryByRole("menuitem", { name: "Runs on" })).toBeNull();
            expect(screen.queryByRole("menuitem", { name: "Tags" })).toBeNull();
            expect(screen.getByRole("menuitem", { name: "New group chat" }).textContent).toBe("New group chat");
        });

        it("shows the active-filter dot on Mine only, and keeps Mine's choices while the Shared view is on", () => {
            act(() => {
                useThreadListUIStore.getState().setSelectedCategory("coding");
            });
            const { unmount } = render(<ThreadListDock />);

            expect(Object.hasOwn(screen.getByRole("button", { name: "Search filters" }).dataset, "filtered")).toBe(true);
            unmount();

            sharedView.isShared = true;
            render(<ThreadListDock />);

            expect(Object.hasOwn(screen.getByRole("button", { name: "Search filters" }).dataset, "filtered")).toBe(false);
            expect(useThreadListUIStore.getState().selectedCategory).toBe("coding");
        });

        it("filters by the computer chosen under Runs on, and shows the active-filter dot", async () => {
            const user = await openMenu();

            await user.click(screen.getByRole("menuitem", { name: "Runs on" }));
            await userEvent.click(await screen.findByRole("button", { name: "Laptop" }));

            expect(useThreadListUIStore.getState().selectedRunner).toBe("laptop");
            expect(Object.hasOwn(screen.getByLabelText("Search filters").dataset, "filtered")).toBe(true);
        });

        it("enters selection mode, shows the shortcuts and opens the group chat dialog outside the menu", async () => {
            const user = await openMenu();

            await user.click(screen.getByRole("menuitem", { name: "Select multiple chats" }));

            expect(useThreadListUIStore.getState().isSelectionMode).toBe(true);

            await user.click(screen.getByRole("button", { name: "Search filters" }));
            await user.click(await screen.findByRole("menuitem", { name: KEYBOARD_SHORTCUTS_NAME }));

            expect(useThreadListUIStore.getState().showKeyboardHelp).toBe(true);

            await user.click(screen.getByRole("button", { name: "Search filters" }));
            await user.click(await screen.findByRole("menuitem", { name: "New group chat" }));

            expect(screen.getByRole("dialog", { name: undefined }).textContent).toBe("New group chat dialog");
        });
    });
});
