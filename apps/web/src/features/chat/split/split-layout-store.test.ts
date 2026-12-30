// @vitest-environment jsdom

import {
    forgetAllUnlockProofs,
    forgetUnlockProof,
    hasThreadShardLookupFailed,
    isThreadShardKnown,
    noteThreadShard,
    noteThreadShardLookupFailed,
    rememberUnlockProof,
} from "@neore/client-runtime";
import { renderHook } from "@testing-library/react";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { useUIStateStore } from "@/features/layout/stores/ui-state-store";

import { clearComposerDrafts, clearDraftsForSessionSwitch, peekParkedModelState, saveParkedModelState } from "./composer-drafts";
import { watchPaneFocus } from "./pane-state";
import { activeThreadIds } from "./split-layout";
import {
    evictedBusyThreads,
    forgetDeletedChats,
    hydrateSplitLayout,
    openThreadBesideFocusedPane,
    openThreadInSplitView,
    readSavedLayoutOrEmpty,
    showThreadInSplitView,
    survivingPaneAfterDelete,
    tabRoute,
    undoShowThreadInSplitView,
    useSplitLayoutStore,
} from "./split-layout-store";
import { useRegisterTabRoute } from "./tab-strip-focus";

const toastInfo = vi.hoisted(() => vi.fn());
const toastDismiss = vi.hoisted(() => vi.fn());

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("sonner", () => {
    return { toast: { dismiss: toastDismiss, info: toastInfo } };
});

/** What a piece of the toast says: its words are components. */
const wordsOf = (piece: unknown): string => renderToStaticMarkup(piece as ReactElement);

const layoutOf = (panes: string[]) => {
    return {
        focus: 0,
        panes: panes.map((id) => {
            return { active: 0, tabs: [id] };
        }),
        sizes: {},
    };
};

describe("readSavedLayoutOrEmpty", () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("keeps the saved panes when the read fails, so a later change does not overwrite them", async () => {
        localStorage.setItem("chat-split-layout", JSON.stringify({ state: { layout: layoutOf(["a"]) }, version: 1 }));
        // zustand swallows a failed read: the store just stays un-hydrated, with an empty layout.
        vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
            throw new Error("storage unavailable");
        });

        await expect(readSavedLayoutOrEmpty()).resolves.toBeUndefined();
        useSplitLayoutStore.getState().dispatch({ threadId: "b", type: "open" });

        vi.restoreAllMocks();
        expect(localStorage.getItem("chat-split-layout")).toContain('"a"');
        expect(localStorage.getItem("chat-split-layout")).not.toContain('"b"');
    });
});

describe("a layout saved before panes held tabs", () => {
    afterEach(() => {
        localStorage.removeItem("chat-split-layout");
    });

    it("loads as one tab per pane, and saves in the new shape", async () => {
        vi.resetModules();
        localStorage.setItem("chat-split-layout", JSON.stringify({ state: { layout: { focus: 1, panes: ["a", "b"], sizes: { a: 40, b: 60 } } }, version: 1 }));
        const store = await import("./split-layout-store");

        await store.hydrateSplitLayout();

        const { layout } = store.useSplitLayoutStore.getState();

        expect(layout).toEqual({
            focus: 1,
            panes: [
                { active: 0, tabs: ["a"] },
                { active: 0, tabs: ["b"] },
            ],
            sizes: { a: 40, b: 60 },
        });

        store.useSplitLayoutStore.getState().dispatch({ threadId: "c", type: "open" });

        const saved = JSON.parse(localStorage.getItem("chat-split-layout") as string);

        expect(saved.version).toBe(2);
        expect(saved.state.layout.panes[1]).toEqual({ active: 1, tabs: ["b", "c"] });
    });

    it("loads a malformed saved layout as empty instead of throwing", async () => {
        vi.resetModules();
        localStorage.setItem("chat-split-layout", JSON.stringify({ state: { layout: { panes: [{ tabs: 5 }, null] } }, version: 1 }));
        const store = await import("./split-layout-store");

        await expect(store.hydrateSplitLayout()).resolves.toBeUndefined();
        expect(store.useSplitLayoutStore.getState().layout.panes).toEqual([]);
    });
});

describe("a corrupt saved layout", () => {
    afterEach(() => {
        vi.restoreAllMocks();
        localStorage.removeItem("chat-split-layout");
    });

    it("reads as no saved layout, so the layout saves again", async () => {
        // A fresh store: the module's own store has already been hydrated by the tests above.
        vi.resetModules();
        localStorage.setItem("chat-split-layout", "{not json");
        const store = await import("./split-layout-store");

        await expect(store.hydrateSplitLayout()).resolves.toBeUndefined();
        store.useSplitLayoutStore.getState().dispatch({ threadId: "a", type: "open" });

        expect(localStorage.getItem("chat-split-layout")).toContain('"a"');
    });
});

describe("hydrateSplitLayout", () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("reads the saved layout once for callers that arrive while the read is pending", async () => {
        let hydrated = false;

        vi.spyOn(useSplitLayoutStore.persist, "hasHydrated").mockImplementation(() => hydrated);

        // Both calls below run before the read settles, so the timer is what ends the read.
        const rehydrate = vi.spyOn(useSplitLayoutStore.persist, "rehydrate").mockImplementation(
            () =>
                new Promise<void>((resolve) => {
                    setTimeout(() => {
                        hydrated = true;
                        resolve();
                    }, 0);
                }),
        );

        const first = hydrateSplitLayout();
        const second = hydrateSplitLayout();

        expect(rehydrate).toHaveBeenCalledTimes(1);

        await Promise.all([first, second]);
    });

    it("retries a read that failed", async () => {
        let hydrated = false;

        vi.spyOn(useSplitLayoutStore.persist, "hasHydrated").mockImplementation(() => hydrated);
        const rehydrate = vi
            .spyOn(useSplitLayoutStore.persist, "rehydrate")
            .mockRejectedValueOnce(new Error("storage unavailable"))
            .mockImplementationOnce(async () => {
                hydrated = true;
            });

        await expect(hydrateSplitLayout()).rejects.toThrow("storage unavailable");
        await expect(hydrateSplitLayout()).resolves.toBeUndefined();

        expect(rehydrate).toHaveBeenCalledTimes(2);
    });

    it("rejects when the saved layout could not be read, even though zustand resolves the read", async () => {
        // zustand swallows a failed read: the read resolves, and the store has not hydrated.
        vi.spyOn(useSplitLayoutStore.persist, "hasHydrated").mockReturnValue(false);
        vi.spyOn(useSplitLayoutStore.persist, "rehydrate").mockResolvedValueOnce();

        await expect(hydrateSplitLayout()).rejects.toThrow("could not be read");
    });
});

describe("a click a later one has overtaken", () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("changes no layout once it is overtaken while the saved layout is read", async () => {
        vi.spyOn(useSplitLayoutStore.persist, "hasHydrated").mockReturnValue(true);
        useSplitLayoutStore.setState({ layout: layoutOf(["a"]) });

        const result = await openThreadBesideFocusedPane("b", undefined, () => false);

        expect(result).toBe("superseded");
        expect(activeThreadIds(useSplitLayoutStore.getState().layout)).toEqual(["a"]);
    });
});

describe("setTabInfo", () => {
    it("keeps the stored object when what each tab shows has not changed, so nothing re-renders for it", () => {
        useSplitLayoutStore.setState({ tabInfo: {} });
        useSplitLayoutStore.getState().setTabInfo({ a: { isListed: true, title: "A" } });

        const first = useSplitLayoutStore.getState().tabInfo;

        useSplitLayoutStore.getState().setTabInfo({ a: { isListed: true, title: "A" } });
        expect(useSplitLayoutStore.getState().tabInfo).toBe(first);

        useSplitLayoutStore.getState().setTabInfo({ a: { isListed: true, title: "Renamed" } });
        expect(useSplitLayoutStore.getState().tabInfo).not.toBe(first);
    });
});

describe("an account switch", () => {
    it("keeps the tab titles when the switch has only started, since it may fail, but retires the eviction toast", () => {
        useSplitLayoutStore.setState({ tabThreads: { a: { title: "Still mine" } }, titles: { a: "Still mine" } });
        const dismissed = toastDismiss.mock.calls.length;

        clearDraftsForSessionSwitch("before", "user-1");

        expect(useSplitLayoutStore.getState().tabThreads).toEqual({ a: { title: "Still mine" } });
        expect(useSplitLayoutStore.getState().titles).toEqual({ a: "Still mine" });
        expect(toastDismiss.mock.calls.length).toBeGreaterThanOrEqual(dismissed);
    });

    it("forgets the failed shard lookups and provisional resolutions of the departing account", () => {
        noteThreadShardLookupFailed("t-failed");
        noteThreadShard("t-own", null);

        clearDraftsForSessionSwitch("after", "user-1");

        expect(hasThreadShardLookupFailed("t-failed")).toBe(false);
        expect(isThreadShardKnown("t-own")).toBe(false);
    });

    it("forgets the titles and statuses read for the departing account's chats", () => {
        useSplitLayoutStore.setState({
            busyThreads: { a: "A" },
            isBusyKnown: true,
            tabThreads: { a: { title: "Private plans" } },
            titles: { a: "Private plans" },
        });

        clearDraftsForSessionSwitch("after", "user-1");

        const state = useSplitLayoutStore.getState();

        expect(state.tabThreads).toEqual({});
        expect(state.titles).toEqual({});
        expect(state.busyThreads).toEqual({});
        expect(state.isBusyKnown).toBe(false);
    });
});

describe("a session that ended", () => {
    it("takes the tab titles read for its chats with it, as an account switch does", () => {
        useSplitLayoutStore.setState({ tabThreads: { a: { title: "Private plans" } }, titles: { a: "Private plans" } });

        clearComposerDrafts("user-1");

        expect(useSplitLayoutStore.getState().tabThreads).toEqual({});
        expect(useSplitLayoutStore.getState().titles).toEqual({});
    });
});

describe("a busy tab dropped at the cap", () => {
    afterEach(() => {
        vi.restoreAllMocks();
        toastInfo.mockClear();
    });

    const fill = (): void => {
        const tabs = Array.from({ length: 12 }, (_, i) => `t${i}`);

        useSplitLayoutStore.setState({ layout: { focus: 0, panes: [{ active: 11, tabs }], sizes: {} } });
    };

    it("says which chat left and keeps its parked state when every inactive tab is busy", () => {
        fill();
        useSplitLayoutStore.setState({ isBusyKnown: true, busyThreads: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`t${i}`, `Chat ${i}`])) });

        useSplitLayoutStore.getState().dispatch({ threadId: "new", type: "show" });

        expect(toastInfo).toHaveBeenCalledTimes(1);
        expect(wordsOf(toastInfo.mock.calls[0]?.[0])).toContain("Chat 0");
        expect(evictedBusyThreads.has("t0")).toBe(true);
    });

    it("takes the closed-tab notice and mark back when the show is undone, and leaves a layout the person changed since", async () => {
        // The show reads the saved layout first, so that is done before the layout is set up.
        await hydrateSplitLayout();
        fill();
        useSplitLayoutStore.setState({ isBusyKnown: true, busyThreads: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`t${i}`, `Chat ${i}`])) });
        evictedBusyThreads.clear();
        toastDismiss.mockClear();

        const shown = await showThreadInSplitView("new");

        expect(shown?.evicted).toEqual(["t0"]);
        expect(evictedBusyThreads.has("t0")).toBe(true);
        expect(undoShowThreadInSplitView(shown!)).toBe(true);
        expect(useSplitLayoutStore.getState().layout).toBe(shown!.before);
        expect(evictedBusyThreads.has("t0")).toBe(false);
        expect(toastDismiss).toHaveBeenCalledWith("tab-evicted-t0");

        // A layout that changed after the show is the person's: nothing is undone.
        const again = await showThreadInSplitView("new");
        const theirs = { ...useSplitLayoutStore.getState().layout };

        useSplitLayoutStore.setState({ layout: theirs });
        expect(undoShowThreadInSplitView(again!)).toBe(false);
        expect(useSplitLayoutStore.getState().layout).toBe(theirs);
    });

    it("still returns the record of a show whose layout could not be saved, and clears the notices of an undo that could not be saved", async () => {
        await hydrateSplitLayout();
        fill();
        useSplitLayoutStore.setState({ isBusyKnown: true, busyThreads: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`t${i}`, `Chat ${i}`])) });
        evictedBusyThreads.clear();
        toastDismiss.mockClear();

        // A full storage quota: the layout is published, then saving it throws.
        const quota = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
            throw new Error("QuotaExceededError");
        });

        try {
            const shown = await showThreadInSplitView("new");

            expect(shown?.evicted).toEqual(["t0"]);
            expect(useSplitLayoutStore.getState().layout).toBe(shown!.after);
            expect(undoShowThreadInSplitView(shown!)).toBe(true);
            expect(useSplitLayoutStore.getState().layout).toBe(shown!.before);
            expect(evictedBusyThreads.has("t0")).toBe(false);
            expect(toastDismiss).toHaveBeenCalledWith("tab-evicted-t0");
        } finally {
            quota.mockRestore();
        }
    });

    describe("the PDF preview of the sending chat when a refused move is undone", () => {
        const pdf = { filename: "a.pdf", opener: undefined, threadId: "t11", url: "https://files.test/a.pdf" } as never;

        afterEach(() => {
            forgetAllUnlockProofs();
            useChatUIStore.getState().closeCanvas();
        });

        it("comes back when the switch took its chat off screen, whose panel unmounting closed it", async () => {
            await hydrateSplitLayout();
            fill();
            useChatUIStore.setState({ canvasThreadId: null, isCanvasOpen: true, previewFile: pdf });

            // The show adds the destination as a tab of the sending chat's pane: that chat (t11) is hidden.
            const shown = await showThreadInSplitView("new");

            useChatUIStore.getState().closeCanvas();
            expect(undoShowThreadInSplitView(shown!)).toBe(true);
            expect(useChatUIStore.getState().previewFile).toBe(pdf);
            expect(useChatUIStore.getState().isCanvasOpen).toBe(true);
        });

        it("stays closed when the person dismissed it while its chat was still on screen", async () => {
            await hydrateSplitLayout();
            useSplitLayoutStore.setState({
                layout: {
                    focus: 0,
                    panes: [
                        { active: 0, tabs: ["t11"] },
                        { active: 0, tabs: ["other"] },
                    ],
                    sizes: {},
                },
            });
            useChatUIStore.setState({ canvasThreadId: null, isCanvasOpen: true, previewFile: pdf });

            // The show only moves focus to the other pane: t11 stays on screen with its panel.
            const shown = await showThreadInSplitView("other");

            useChatUIStore.getState().closeCanvas();
            expect(undoShowThreadInSplitView(shown!)).toBe(true);
            expect(useChatUIStore.getState().isCanvasOpen).toBe(false);
            expect(useChatUIStore.getState().previewFile).toBeNull();
        });

        it("stays closed when the chat locked again while the move was pending", async () => {
            await hydrateSplitLayout();
            fill();
            rememberUnlockProof("t11", "proof", Date.now() + 60_000);
            useChatUIStore.setState({ canvasThreadId: null, isCanvasOpen: true, previewFile: pdf });

            const shown = await showThreadInSplitView("new");

            // The relock closes the panel (`useCanvasPanel`), not the switch.
            forgetUnlockProof("t11");
            useChatUIStore.getState().closeCanvas();
            expect(undoShowThreadInSplitView(shown!)).toBe(true);
            expect(useChatUIStore.getState().isCanvasOpen).toBe(false);
        });

        it("does not reopen over a preview the person opened since", async () => {
            await hydrateSplitLayout();
            fill();
            useChatUIStore.setState({ canvasThreadId: null, isCanvasOpen: true, previewFile: pdf });

            const shown = await showThreadInSplitView("new");
            const theirs = { filename: "b.pdf", opener: undefined, threadId: "new", url: "https://files.test/b.pdf" } as never;

            useChatUIStore.getState().closeCanvas();
            useChatUIStore.setState({ isCanvasOpen: true, previewFile: theirs });
            expect(undoShowThreadInSplitView(shown!)).toBe(true);
            expect(useChatUIStore.getState().previewFile).toBe(theirs);
        });
    });

    describe("the open document of a chat the switch took out of the layout", () => {
        const stopWatchers: (() => void)[] = [];

        afterEach(() => {
            for (const stop of stopWatchers) {
                stop();
            }

            stopWatchers.length = 0;

            useChatUIStore.getState().closeCanvas();
            useChatUIStore.setState({ activeDocumentId: null });
        });

        const showWithDocumentOfEvictedTab = async () => {
            await hydrateSplitLayout();
            fill();
            useSplitLayoutStore.setState({ busyThreads: {}, isBusyKnown: true });
            stopWatchers.push(watchPaneFocus());
            // The oldest tab (t0) has the document open; the show closes that tab, and its document goes to the focused pane's chat.
            useChatUIStore.setState({ activeDocumentId: "doc-1", canvasThreadId: "t0", isCanvasOpen: true, previewFile: null });

            return showThreadInSplitView("new");
        };

        it("goes back to its chat when the move is refused and nothing was opened since", async () => {
            const shown = await showWithDocumentOfEvictedTab();

            expect(useChatUIStore.getState().canvasThreadId).toBe("new");
            expect(undoShowThreadInSplitView(shown!)).toBe(true);
            expect(useChatUIStore.getState().canvasThreadId).toBe("t0");
        });

        it("stays where it is when the person opened another document there since", async () => {
            const shown = await showWithDocumentOfEvictedTab();

            useChatUIStore.setState({ activeDocumentId: "doc-2" });
            expect(undoShowThreadInSplitView(shown!)).toBe(true);
            // Not handed back to the closed tab: the document is the person's, and the restored layout hands it to the focused chat as any layout does.
            expect(useChatUIStore.getState().canvasThreadId).not.toBe("t0");
            expect(useChatUIStore.getState().activeDocumentId).toBe("doc-2");
        });
    });

    it("keeps an evicted tab's parked model choices through a refused move, which the layout change would otherwise prune", async () => {
        await hydrateSplitLayout();
        fill();
        // Every tab is idle, so the show closes the oldest one to make room, and its parked model choices go with it.
        useSplitLayoutStore.setState({ busyThreads: {}, isBusyKnown: true });
        const stopWatching = watchPaneFocus();

        const choices = { comparisonMode: false, mode: "chat", model: "model-a" } as never;

        saveParkedModelState("t0", choices);

        try {
            const shown = await showThreadInSplitView("new");

            expect(shown?.evicted).toEqual(["t0"]);
            expect(peekParkedModelState("t0")).toBeUndefined();
            expect(undoShowThreadInSplitView(shown!)).toBe(true);
            expect(peekParkedModelState("t0")).toBe(choices);
        } finally {
            stopWatching();
        }
    });

    it("marks the chat as kept before the layout is published, so the subscribers that prune parked state see it", () => {
        fill();
        useSplitLayoutStore.setState({ isBusyKnown: true, busyThreads: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`t${i}`, `Chat ${i}`])) });
        evictedBusyThreads.clear();

        let keptWhenPublished: boolean | undefined;
        const unsubscribe = useSplitLayoutStore.subscribe(() => {
            keptWhenPublished ??= evictedBusyThreads.has("t0");
        });

        useSplitLayoutStore.getState().dispatch({ threadId: "new", type: "show" });
        unsubscribe();

        expect(keptWhenPublished).toBe(true);
    });

    it("offers the closed tab back in the toast, which reopens the chat directly", () => {
        fill();
        useSplitLayoutStore.setState({ busyThreads: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`t${i}`, `Chat ${i}`])), isBusyKnown: true });
        const navigate = vi.fn();

        tabRoute.navigate = navigate;
        useSplitLayoutStore.getState().dispatch({ threadId: "new", type: "show" });

        const options = toastInfo.mock.calls[0]?.[1] as { action: { label: unknown; onClick: () => void } };

        expect(wordsOf(toastInfo.mock.calls[0]?.[0])).not.toContain("sidebar");
        expect(wordsOf(options.action.label)).toBe("Reopen");
        expect(useSplitLayoutStore.getState().layout.panes[0]?.tabs).not.toContain("t0");

        options.action.onClick();

        expect(useSplitLayoutStore.getState().layout.panes[0]?.tabs).toContain("t0");
        expect(navigate).toHaveBeenCalledWith("t0");
        tabRoute.navigate = undefined;
    });

    it("names the closed tab from what the tab showed, the locked placeholder included, before it falls back to Chat", () => {
        fill();
        useSplitLayoutStore.setState({ busyThreads: {}, isBusyKnown: false, tabInfo: { t0: { title: "Locked chat" } }, titles: {} });

        useSplitLayoutStore.getState().dispatch({ threadId: "new", type: "show" });

        expect(wordsOf(toastInfo.mock.calls[0]?.[0])).toContain("Locked chat");
    });

    it("takes the toast down on an account clear, and its Reopen does nothing for the next account", () => {
        fill();
        useSplitLayoutStore.setState({ busyThreads: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`t${i}`, `Chat ${i}`])), isBusyKnown: true });

        useSplitLayoutStore.getState().dispatch({ threadId: "new", type: "show" });

        const options = toastInfo.mock.calls[0]?.[1] as { action: { onClick: () => void }; id: string };

        expect(options.id).toBe("tab-evicted-t0");

        clearDraftsForSessionSwitch("after", "user-1");
        expect(toastDismiss).toHaveBeenCalledWith("tab-evicted-t0");

        useSplitLayoutStore.setState({ layout: { focus: 0, panes: [{ active: 0, tabs: ["next-account"] }], sizes: {} } });
        options.action.onClick();

        expect(useSplitLayoutStore.getState().layout.panes[0]?.tabs).toEqual(["next-account"]);
    });

    it("keeps Reopen landing on the chat after the split view that registered the route has gone", () => {
        fill();
        useSplitLayoutStore.setState({ busyThreads: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`t${i}`, `Chat ${i}`])), isBusyKnown: true });
        const navigate = vi.fn();
        const { unmount } = renderHook(() => useRegisterTabRoute(navigate));

        unmount();
        useSplitLayoutStore.getState().dispatch({ threadId: "new", type: "show" });
        (toastInfo.mock.calls[0]?.[1] as { action: { onClick: () => void } }).action.onClick();

        expect(navigate).toHaveBeenCalledWith("t0");
        tabRoute.navigate = undefined;
    });

    it("makes an old toast's Reopen a no-op as soon as a switch starts", () => {
        fill();
        useSplitLayoutStore.setState({ busyThreads: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`t${i}`, `Chat ${i}`])), isBusyKnown: true });
        useSplitLayoutStore.getState().dispatch({ threadId: "new", type: "show" });

        const options = toastInfo.mock.calls.at(-1)?.[1] as { action: { onClick: () => void } };

        clearDraftsForSessionSwitch("before", "user-1");
        useSplitLayoutStore.setState({ layout: { focus: 0, panes: [{ active: 0, tabs: ["other"] }], sizes: {} } });
        options.action.onClick();

        expect(useSplitLayoutStore.getState().layout.panes[0]?.tabs).toEqual(["other"]);
    });

    it("treats every tab as busy until the busy state is known, so a restored layout loses none silently", () => {
        fill();
        useSplitLayoutStore.setState({ busyThreads: {}, isBusyKnown: false });
        evictedBusyThreads.clear();

        useSplitLayoutStore.getState().dispatch({ threadId: "new", type: "show" });

        expect(toastInfo).toHaveBeenCalledTimes(1);
        expect(evictedBusyThreads.has("t0")).toBe(true);
    });

    it("stays quiet when an idle tab made the room", () => {
        fill();
        useSplitLayoutStore.setState({ isBusyKnown: true, busyThreads: { t0: "Chat 0" } });

        useSplitLayoutStore.getState().dispatch({ threadId: "new", type: "show" });

        expect(toastInfo).not.toHaveBeenCalled();
        expect(useSplitLayoutStore.getState().layout.panes[0]?.tabs).toContain("t0");
    });
});

describe("showThreadInSplitView (plain navigation)", () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("adds the chat as a tab of the focused pane and keeps the one it was on", async () => {
        vi.spyOn(useSplitLayoutStore.persist, "hasHydrated").mockReturnValue(true);
        useSplitLayoutStore.setState({ layout: layoutOf(["a", "b"]) });

        await showThreadInSplitView("c");

        expect(useSplitLayoutStore.getState().layout.panes).toEqual([
            { active: 1, tabs: ["a", "c"] },
            { active: 0, tabs: ["b"] },
        ]);
    });

    it("focuses the tab of a chat that is open in another pane instead of adding a second one", async () => {
        vi.spyOn(useSplitLayoutStore.persist, "hasHydrated").mockReturnValue(true);
        useSplitLayoutStore.setState({ layout: layoutOf(["a", "b"]) });

        await showThreadInSplitView("b");

        expect(useSplitLayoutStore.getState().layout.focus).toBe(1);
        expect(useSplitLayoutStore.getState().layout.panes).toHaveLength(2);
    });
});

describe("openThreadInSplitView (the sidebar's Open in split view)", () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("opens the chat as a second pane, not as a tab of the focused pane", async () => {
        vi.spyOn(useSplitLayoutStore.persist, "hasHydrated").mockReturnValue(true);
        useSplitLayoutStore.setState({ layout: layoutOf(["a"]) });

        await expect(openThreadInSplitView("b")).resolves.toBe("opened");

        expect(useSplitLayoutStore.getState().layout.panes).toEqual([
            { active: 0, tabs: ["a"] },
            { active: 0, tabs: ["b"] },
        ]);
        expect(useSplitLayoutStore.getState().layout.focus).toBe(1);
    });

    it("refuses a fourth pane with full, changing nothing", async () => {
        vi.spyOn(useSplitLayoutStore.persist, "hasHydrated").mockReturnValue(true);
        useSplitLayoutStore.setState({ layout: layoutOf(["a", "b", "c"]) });
        const before = useSplitLayoutStore.getState().layout;

        await expect(openThreadInSplitView("d")).resolves.toBe("full");
        expect(useSplitLayoutStore.getState().layout).toBe(before);
    });

    it("opens a fourth pane while the panes scroll", async () => {
        vi.spyOn(useSplitLayoutStore.persist, "hasHydrated").mockReturnValue(true);
        useSplitLayoutStore.setState({ layout: layoutOf(["a", "b", "c"]) });
        useUIStateStore.getState().setUserPreferences({ scrollingPanes: true });

        const result = await openThreadInSplitView("d");

        useUIStateStore.getState().setUserPreferences({ scrollingPanes: false });

        expect(result).toBe("opened");
        expect(useSplitLayoutStore.getState().layout.panes).toHaveLength(4);
    });

    it("moves a background tab into its own pane instead of swapping it into its pane", async () => {
        vi.spyOn(useSplitLayoutStore.persist, "hasHydrated").mockReturnValue(true);
        useSplitLayoutStore.setState({ layout: { focus: 0, panes: [{ active: 0, tabs: ["a", "s"] }], sizes: {} } });

        await expect(openThreadInSplitView("s")).resolves.toBe("opened");
        expect(useSplitLayoutStore.getState().layout.panes).toEqual([
            { active: 0, tabs: ["a"] },
            { active: 0, tabs: ["s"] },
        ]);
    });

    it("brings a background tab into view when every pane is taken, and reports focused", async () => {
        vi.spyOn(useSplitLayoutStore.persist, "hasHydrated").mockReturnValue(true);
        useSplitLayoutStore.setState({
            layout: {
                focus: 1,
                panes: [
                    { active: 0, tabs: ["a", "s"] },
                    { active: 0, tabs: ["b"] },
                    { active: 0, tabs: ["c"] },
                ],
                sizes: {},
            },
        });

        await expect(openThreadInSplitView("s")).resolves.toBe("focused");
        expect(activeThreadIds(useSplitLayoutStore.getState().layout)).toEqual(["s", "b", "c"]);
    });

    it("focuses a chat that is already open", async () => {
        vi.spyOn(useSplitLayoutStore.persist, "hasHydrated").mockReturnValue(true);
        useSplitLayoutStore.setState({ layout: layoutOf(["a", "b", "c"]) });

        await expect(openThreadInSplitView("b")).resolves.toBe("focused");
        expect(useSplitLayoutStore.getState().layout.focus).toBe(1);
    });
});

describe("forgetDeletedChats", () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("removes a deleted hidden tab while another chat is active, and keeps the active chat", async () => {
        vi.spyOn(useSplitLayoutStore.persist, "hasHydrated").mockReturnValue(true);
        useSplitLayoutStore.setState({
            layout: {
                focus: 0,
                panes: [
                    { active: 0, tabs: ["a", "h", "k"] },
                    { active: 0, tabs: ["b"] },
                ],
                sizes: {},
            },
        });

        await forgetDeletedChats(["h"]);

        expect(useSplitLayoutStore.getState().layout.panes).toEqual([
            { active: 0, tabs: ["a", "k"] },
            { active: 0, tabs: ["b"] },
        ]);
    });
});

describe("survivingPaneAfterDelete", () => {
    const readable =
        (...missing: string[]) =>
        async (threadId: string) => {
            if (missing.includes(threadId)) {
                throw new Error("NOT_FOUND");
            }

            return { _id: threadId };
        };

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("picks the first open pane that survives, once the saved layout has loaded", async () => {
        useUIStateStore.setState({ preferences: { ...useUIStateStore.getState().preferences, splitViewEnabled: true } });
        let hydrated = false;

        vi.spyOn(useSplitLayoutStore.persist, "hasHydrated").mockImplementation(() => hydrated);
        vi.spyOn(useSplitLayoutStore.persist, "rehydrate").mockImplementation(async () => {
            useSplitLayoutStore.setState({ layout: layoutOf(["A", "B", "C"]) });
            hydrated = true;
        });

        await expect(survivingPaneAfterDelete(["A"], readable())).resolves.toBe("B");
    });

    it("has no survivor when the saved layout cannot be read, so the delete still completes", async () => {
        useUIStateStore.setState({ preferences: { ...useUIStateStore.getState().preferences, splitViewEnabled: true } });
        vi.spyOn(useSplitLayoutStore.persist, "hasHydrated").mockReturnValue(false);
        vi.spyOn(useSplitLayoutStore.persist, "rehydrate").mockResolvedValueOnce();

        await expect(survivingPaneAfterDelete(["A"], readable())).resolves.toBeUndefined();
    });

    it("passes over a pane whose chat was deleted elsewhere, and falls back to none", async () => {
        useUIStateStore.setState({ preferences: { ...useUIStateStore.getState().preferences, splitViewEnabled: true } });
        vi.spyOn(useSplitLayoutStore.persist, "hasHydrated").mockReturnValue(true);
        useSplitLayoutStore.setState({ layout: layoutOf(["A", "B", "C"]) });

        await expect(survivingPaneAfterDelete(["A"], readable("B"))).resolves.toBe("C");
        await expect(survivingPaneAfterDelete(["A"], readable("B", "C"))).resolves.toBeUndefined();
    });

    it("falls back on a background tab when no pane's chat survives", async () => {
        useUIStateStore.setState({ preferences: { ...useUIStateStore.getState().preferences, splitViewEnabled: true } });
        vi.spyOn(useSplitLayoutStore.persist, "hasHydrated").mockReturnValue(true);
        useSplitLayoutStore.setState({ layout: { focus: 0, panes: [{ active: 0, tabs: ["A", "B", "C"] }], sizes: {} } });

        await expect(survivingPaneAfterDelete(["A"], readable())).resolves.toBe("B");
        await expect(survivingPaneAfterDelete(["A"], readable("B"))).resolves.toBe("C");
    });

    it("has no survivor when the preference is off", async () => {
        useUIStateStore.setState({ preferences: { ...useUIStateStore.getState().preferences, splitViewEnabled: false } });

        await expect(survivingPaneAfterDelete(["A"], readable())).resolves.toBeUndefined();
    });
});
