// @vitest-environment jsdom

/** The section bar: counts from the loaded rows, one section on a click, several on a shift-click, never none. */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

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

vi.mock("@/lib/native/bridge", () => {
    return { getAddProjectBridge: () => undefined };
});

const sharedView = vi.hoisted(() => {
    return { count: 0, isOffered: false, isShared: false, setShared: vi.fn() };
});

vi.mock("@/features/chat/shared/use-shared-threads", () => {
    return { useSharedView: () => sharedView };
});

const { default: SectionBar } = await import("./section-bar");
const { useThreadListUIStore } = await import("./stores/thread-list-ui-store");

const SHARED = /^Shared/u;
const NEEDS_YOU = /^Needs you/u;
const counts = { active: 9, archived: 48, snoozed: 3 };

/** A fresh page load: new copies of the bar and its store, which has not read the saved choice yet. */
const freshLoad = async () => {
    vi.resetModules();

    const bar = await import("./section-bar");
    const store = await import("./stores/thread-list-ui-store");

    act(() => {
        store.useThreadListUIStore.getState().setSectionCounts(counts);
    });

    return { FreshBar: bar.default, freshStore: store.useThreadListUIStore };
};

const pressed = () =>
    screen
        .getAllByRole("button")
        .filter((button) => button.getAttribute("aria-pressed") === "true")
        .map((button) => button.getAttribute("aria-label"));

describe("SectionBar", () => {
    beforeEach(() => {
        Object.assign(sharedView, { count: 0, isOffered: false, isShared: false });
        sharedView.setShared.mockClear();
        localStorage.clear();
        useThreadListUIStore.getState().reset();
        act(() => {
            useThreadListUIStore.getState().setSectionCounts(counts);
        });
    });

    it("names each section with its count, as a group, with Active pressed by default", () => {
        render(<SectionBar />);

        expect(screen.getByRole("group", { name: "Thread sections (shift-click to show several)" })).toBeTruthy();

        for (const name of ["Active, 9", "Snoozed, 3", "Archived, 48"]) {
            expect(screen.getByRole("button", { name })).toBeTruthy();
        }

        // Needs you is the first group of Active, with its own count: the bar has no cell for it.
        expect(screen.queryByRole("button", { name: NEEDS_YOU })).toBeNull();

        expect(pressed()).toEqual(["Active, 9"]);
    });

    it("shows no number for an empty section, keeps its name and gives every button a visible name", () => {
        act(() => {
            useThreadListUIStore.getState().setSectionCounts({ ...counts, archived: 0 });
        });
        render(<SectionBar />);

        expect(screen.getByRole("button", { name: "Archived, 0" }).textContent).toBe("Archived");
        expect(screen.getByRole("button", { name: "Active, 9" }).textContent).toBe("Active 9");
    });

    it("shows only the clicked section", () => {
        render(<SectionBar />);

        fireEvent.click(screen.getByRole("button", { name: "Archived, 48" }));

        expect(pressed()).toEqual(["Archived, 48"]);
        expect(useThreadListUIStore.getState().sectionFilter).toEqual(["archived"]);
    });

    it("adds a section on a shift-click, takes it out on another, and never ends up with none", () => {
        render(<SectionBar />);

        fireEvent.click(screen.getByRole("button", { name: "Archived, 48" }), { shiftKey: true });

        expect(pressed()).toEqual(["Active, 9", "Archived, 48"]);

        fireEvent.click(screen.getByRole("button", { name: "Active, 9" }), { shiftKey: true });
        fireEvent.click(screen.getByRole("button", { name: "Archived, 48" }), { shiftKey: true });

        expect(pressed()).toEqual(["Archived, 48"]);
    });

    it("leaves out Snoozed while nothing is in it, unless the filter still names it", () => {
        act(() => {
            useThreadListUIStore.getState().setSectionCounts({ ...counts, snoozed: 0 });
        });
        const { unmount } = render(<SectionBar />);

        expect(screen.queryByRole("button", { name: "Snoozed, 0" })).toBeNull();
        unmount();

        act(() => {
            useThreadListUIStore.getState().setSectionFilter(["snoozed"]);
        });
        render(<SectionBar />);

        expect(screen.getByRole("button", { name: "Snoozed, 0" })).toBeTruthy();
    });

    it("drops the selection and its shift-click anchor on a section switch, so a range cannot start from the old section's rows", () => {
        act(() => {
            useThreadListUIStore.setState({ lastSelectedIndex: 4, selectedThreadIds: new Set(["t1"]) });
        });
        render(<SectionBar />);

        fireEvent.click(screen.getByRole("button", { name: "Archived, 48" }));

        const { lastSelectedIndex, selectedThreadIds } = useThreadListUIStore.getState();

        expect(lastSelectedIndex).toBe(-1);
        expect(selectedThreadIds.size).toBe(0);
    });

    it("is hidden while a search is typed", () => {
        render(<SectionBar />);

        act(() => {
            useThreadListUIStore.getState().setSearchQuery("budget");
        });

        expect(screen.queryByRole("group", { name: "Thread sections (shift-click to show several)" })).toBeNull();

        act(() => {
            useThreadListUIStore.getState().setSearchQuery("");
        });

        expect(screen.getByRole("group", { name: "Thread sections (shift-click to show several)" })).toBeTruthy();
    });

    describe("Shared", () => {
        it("is offered once somebody shared a chat", () => {
            const { rerender } = render(<SectionBar />);

            expect(screen.queryByRole("button", { name: SHARED })).toBeNull();

            Object.assign(sharedView, { count: 2, isOffered: true });
            rerender(<SectionBar key="loaded" />);

            expect(screen.getByRole("button", { name: "Shared, 2" }).getAttribute("aria-pressed")).toBe("false");
        });

        it("opens the shared list and leaves selection mode, so no hidden row stays selected for a bulk action", () => {
            Object.assign(sharedView, { count: 2, isOffered: true });
            useThreadListUIStore.getState().enterSelectionMode();
            render(<SectionBar />);

            fireEvent.click(screen.getByRole("button", { name: "Shared, 2" }));

            expect(sharedView.setShared).toHaveBeenCalledWith(true);
            expect(useThreadListUIStore.getState().isSelectionMode).toBe(false);
        });

        it("is the only one pressed while it is open, and a click on a section goes back to that section alone", () => {
            Object.assign(sharedView, { count: 2, isOffered: true, isShared: true });
            render(<SectionBar />);

            expect(pressed()).toEqual(["Shared, 2"]);

            fireEvent.click(screen.getByRole("button", { name: "Archived" }), { shiftKey: true });

            expect(sharedView.setShared).toHaveBeenCalledWith(false);
            expect(useThreadListUIStore.getState().sectionFilter).toEqual(["archived"]);
        });

        it("shows no count of the own list while it is open, since nothing keeps those current", () => {
            Object.assign(sharedView, { count: 2, isOffered: true, isShared: true });
            render(<SectionBar />);

            expect(screen.getAllByRole("button").map((button) => button.getAttribute("aria-label"))).toEqual(["Active", "Shared, 2", "Archived"]);
        });

        it("has no number while it is open and its chats are not known, as while they load", () => {
            Object.assign(sharedView, { count: 0, isOffered: true, isShared: true });
            render(<SectionBar />);

            expect(pressed()).toEqual(["Shared"]);
        });

        it("asks the list to open the section picked, even the one shown before", () => {
            Object.assign(sharedView, { count: 2, isOffered: true, isShared: true });
            act(() => {
                useThreadListUIStore.getState().setSectionFilter(["archived"]);
                useThreadListUIStore.setState({ sectionsToOpen: [] });
            });
            render(<SectionBar />);

            fireEvent.click(screen.getByRole("button", { name: "Archived" }));

            expect(useThreadListUIStore.getState().sectionsToOpen).toEqual(["archived"]);
        });

        it("stays in reach during a search, beside the own list, and a switch keeps the saved sections", () => {
            Object.assign(sharedView, { count: 2, isOffered: true, isShared: true });
            act(() => {
                useThreadListUIStore.getState().setSectionFilter(["archived"]);
                useThreadListUIStore.getState().setSearchQuery("budget");
            });
            render(<SectionBar />);

            expect(screen.getAllByRole("button").map((button) => button.getAttribute("aria-label"))).toEqual(["Active", "Shared, 2"]);

            fireEvent.click(screen.getByRole("button", { name: "Active" }));

            expect(sharedView.setShared).toHaveBeenCalledWith(false);
            expect(useThreadListUIStore.getState().sectionFilter).toEqual(["archived"]);
        });
    });

    it("keeps the choice for the next visit, read after mount", async () => {
        const { unmount } = render(<SectionBar />);

        fireEvent.click(screen.getByRole("button", { name: "Snoozed, 3" }));
        unmount();

        expect(localStorage.getItem("thread-list-sections")).toContain("snoozed");

        // The next visit: a store that starts from its default and reads the saved choice once the bar is mounted.
        const { FreshBar, freshStore } = await freshLoad();

        render(<FreshBar />);
        await act(async () => {
            await freshStore.persist.rehydrate();
        });

        expect(pressed()).toEqual(["Snoozed, 3"]);
    });

    it("falls back to Active for a saved choice that names nothing known", async () => {
        localStorage.setItem("thread-list-sections", JSON.stringify({ state: { sectionFilter: ["gone"] }, version: 1 }));

        const { FreshBar, freshStore } = await freshLoad();

        render(<FreshBar />);
        await act(async () => {
            await freshStore.persist.rehydrate();
        });

        expect(pressed()).toEqual(["Active, 9"]);
    });

    it.each([
        ["only Needs you, a cell the bar no longer has,", ["needsYou"], ["Active, 9"]],
        ["Needs you beside Archived", ["needsYou", "archived"], ["Archived, 48"]],
    ] as const)("reads a saved choice of %s as what is left of it, Active when nothing is", async (_case, saved, shown) => {
        localStorage.setItem("thread-list-sections", JSON.stringify({ state: { sectionFilter: saved }, version: 1 }));

        const { FreshBar, freshStore } = await freshLoad();

        render(<FreshBar />);
        await act(async () => {
            await freshStore.persist.rehydrate();
        });

        expect(pressed()).toEqual(shown);
    });

    it.each([
        ["storage is blocked", "getItem"],
        ["storage refuses the write, leaving an older saved choice", "setItem"],
    ] as const)("keeps the choice made this visit when the bar mounts again and %s", async (_case, refused) => {
        localStorage.setItem("thread-list-sections", JSON.stringify({ state: { sectionFilter: ["archived"] }, version: 1 }));

        const { FreshBar, freshStore } = await freshLoad();
        const { unmount } = render(<FreshBar />);

        await act(async () => {
            await freshStore.persist.rehydrate();
        });

        const blocked = vi.spyOn(Storage.prototype, refused).mockImplementation(() => {
            throw new Error("blocked");
        });

        try {
            fireEvent.click(screen.getByRole("button", { name: "Snoozed, 3" }));
            unmount();

            render(<FreshBar />);
            await act(async () => {
                await freshStore.persist.rehydrate();
            });

            expect(pressed()).toEqual(["Snoozed, 3"]);
        } finally {
            blocked.mockRestore();
        }
    });

    it("keeps the selection when the section already shown is clicked again", () => {
        act(() => {
            useThreadListUIStore.setState({ lastSelectedIndex: 2, selectedThreadIds: new Set(["t1"]) });
        });
        render(<SectionBar />);

        fireEvent.click(screen.getByRole("button", { name: "Active, 9" }));

        const { lastSelectedIndex, selectedThreadIds } = useThreadListUIStore.getState();

        expect(lastSelectedIndex).toBe(2);
        expect([...selectedThreadIds]).toEqual(["t1"]);
    });
});
