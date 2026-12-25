import { describe, expect, it } from "vitest";

import type { ReferenceSelection } from "@/features/chat/components/reference-picker/types";
import type { PendingAttachment } from "@/features/chat/core/stores/chat-ui-store";

import { clearComposerDrafts, saveComposerDraft, takeComposerDraftState, useParkedDraftStore } from "./composer-drafts";
import type { SplitLayout } from "./split-layout";
import {
    activeThreadIds,
    DEFAULT_PANE_PX,
    findTab,
    initialSplitLayout,
    MAX_PANE_PX,
    MAX_PANES,
    MAX_SCROLLING_PANES,
    MAX_TABS,
    MIN_PANE_PX,
    parseSplitLayout,
    splitLayoutReducer,
} from "./split-layout";

/** One pane per chat, as the old layout held them. */
const opened = (...ids: string[]): SplitLayout => {
    let layout = initialSplitLayout();

    for (const threadId of ids) {
        layout = splitLayoutReducer(layout, { threadId, type: "openBeside" });
    }

    return layout;
};

/** Opens each chat in the focused pane as a tab. */
const tabbed = (...ids: string[]): SplitLayout => {
    let layout = initialSplitLayout();

    for (const threadId of ids) {
        layout = splitLayoutReducer(layout, { threadId, type: "open" });
    }

    return layout;
};

const pane = (...tabs: string[]) => {
    return { active: 0, tabs };
};

describe("split layout limits", () => {
    it("allows three panes of at least 360px", () => {
        expect(MAX_PANES).toBe(3);
        expect(MIN_PANE_PX).toBe(360);
    });
});

describe("open", () => {
    it("starts the layout with a pane holding the chat", () => {
        expect(tabbed("a")).toEqual({ focus: 0, panes: [pane("a")], sizes: {} });
    });

    it("adds the chat as a new tab of the focused pane and shows it", () => {
        const layout = tabbed("a", "b");

        expect(layout.panes).toEqual([{ active: 1, tabs: ["a", "b"] }]);
        expect(layout.focus).toBe(0);
    });

    it("adds the tab to the focused pane, not another", () => {
        const layout = splitLayoutReducer({ ...opened("a", "b"), focus: 0 }, { threadId: "c", type: "open" });

        expect(layout.panes).toEqual([{ active: 1, tabs: ["a", "c"] }, pane("b")]);
    });

    it("focuses the tab of a chat that is already open in another pane, switching that pane's active tab", () => {
        const layout = splitLayoutReducer({ focus: 1, panes: [{ active: 0, tabs: ["a", "b"] }, pane("c")], sizes: {} }, { threadId: "b", type: "open" });

        expect(layout.panes[0]).toEqual({ active: 1, tabs: ["a", "b"] });
        expect(layout.focus).toBe(0);
        expect(findTab(layout, "b")).toEqual({ pane: 0, tab: 1 });
    });

    it("never adds a chat twice", () => {
        const layout = splitLayoutReducer(tabbed("a", "b"), { threadId: "a", type: "open" });

        expect(layout.panes).toEqual([{ active: 0, tabs: ["a", "b"] }]);
    });

    it("returns the same layout when the chat is already the focused pane's active tab", () => {
        const layout = opened("a", "b");

        expect(splitLayoutReducer(layout, { threadId: "b", type: "open" })).toBe(layout);
    });

    it("moves the pane's width to the chat that becomes its active tab", () => {
        const sized = splitLayoutReducer(opened("a", "b"), { sizes: { a: 40, b: 60 }, type: "resize" });
        const layout = splitLayoutReducer(sized, { threadId: "c", type: "open" });

        expect(layout.sizes).toEqual({ a: 40, c: 60 });
    });

    it("drops the oldest inactive tab when the pane is at the cap, and shows the new one", () => {
        const ids = Array.from({ length: MAX_TABS }, (_, i) => `t${i}`);
        // t0 is the oldest but active: the oldest inactive tab is t1.
        const full: SplitLayout = { focus: 0, panes: [{ active: 0, tabs: ids }], sizes: {} };
        const layout = splitLayoutReducer(full, { threadId: "new", type: "open" });

        expect(layout.panes[0]?.tabs).toHaveLength(MAX_TABS);
        expect(layout.panes[0]?.tabs).toEqual([...ids.filter((id) => id !== "t1"), "new"]);
        expect(activeThreadIds(layout)).toEqual(["new"]);
    });

    it("keeps pane count and tab limits over any run of opens", () => {
        let layout = opened("p1", "p2", "p3");

        for (let i = 0; i < 40; i += 1) {
            layout = splitLayoutReducer(layout, { threadId: `x${i}`, type: "open" });
            layout = splitLayoutReducer(layout, { index: i % 3, type: "focus" });
        }

        const all = layout.panes.flatMap((p) => p.tabs);

        expect(layout.panes).toHaveLength(MAX_PANES);
        expect(new Set(all).size).toBe(all.length);

        for (const p of layout.panes) {
            expect(p.tabs.length).toBeLessThanOrEqual(MAX_TABS);
            expect(p.active).toBeLessThan(p.tabs.length);
        }
    });
});

describe("show", () => {
    it("starts the layout with the chat when there are no panes", () => {
        expect(splitLayoutReducer(initialSplitLayout(), { threadId: "a", type: "show" })).toEqual({ focus: 0, panes: [pane("a")], sizes: {} });
    });

    it("focuses an open chat", () => {
        expect(splitLayoutReducer(opened("a", "b"), { threadId: "a", type: "show" }).focus).toBe(0);
    });

    it("adds a chat that is not open as a tab of the focused pane, even when every pane is taken", () => {
        const layout = splitLayoutReducer({ ...opened("a", "b", "c"), focus: 1 }, { threadId: "d", type: "show" });

        expect(layout.panes).toEqual([pane("a"), { active: 1, tabs: ["b", "d"] }, pane("c")]);
        expect(layout.focus).toBe(1);
    });

    it("keeps every chat the route has been on as a tab, the newest active", () => {
        let layout = splitLayoutReducer(initialSplitLayout(), { threadId: "a", type: "show" });

        layout = splitLayoutReducer(layout, { threadId: "b", type: "show" });
        layout = splitLayoutReducer(layout, { threadId: "c", type: "show" });

        expect(layout.panes).toEqual([{ active: 2, tabs: ["a", "b", "c"] }]);
    });

    it("focuses the tab of a chat that is open in a background tab, in whichever pane holds it", () => {
        const layout = splitLayoutReducer({ focus: 1, panes: [{ active: 0, tabs: ["a", "b"] }, pane("c")], sizes: {} }, { threadId: "b", type: "show" });

        expect(layout.panes[0]).toEqual({ active: 1, tabs: ["a", "b"] });
        expect(layout.focus).toBe(0);
    });

    it("hands the width of the pane to the chat that becomes its active tab", () => {
        const sized = splitLayoutReducer(opened("a", "b"), { sizes: { a: 40, b: 60 }, type: "resize" });

        expect(splitLayoutReducer(sized, { threadId: "c", type: "show" }).sizes).toEqual({ a: 40, c: 60 });
    });

    it("drops the oldest inactive tab of a pane at the cap", () => {
        let layout = initialSplitLayout();

        for (let i = 0; i < MAX_TABS + 1; i += 1) {
            layout = splitLayoutReducer(layout, { threadId: `t${i}`, type: "show" });
        }

        expect(layout.panes[0]?.tabs).toHaveLength(MAX_TABS);
        expect(layout.panes[0]?.tabs[0]).toBe("t1");
        expect(layout.panes[0]?.tabs.at(-1)).toBe(`t${MAX_TABS}`);
        expect(layout.panes[0]?.active).toBe(MAX_TABS - 1);
    });
});

describe("eviction at the cap", () => {
    const full = (): SplitLayout => {
        let layout = initialSplitLayout();

        for (let i = 0; i < MAX_TABS; i += 1) {
            layout = splitLayoutReducer(layout, { threadId: `t${i}`, type: "open" });
        }

        return layout;
    };

    it("drops the oldest inactive tab that is not busy", () => {
        const layout = splitLayoutReducer(full(), { isBusy: (id) => id === "t0" || id === "t1", threadId: "new", type: "show" });

        expect(layout.panes[0]?.tabs).not.toContain("t2");
        expect(layout.panes[0]?.tabs).toContain("t0");
        expect(layout.panes[0]?.tabs).toContain("t1");
    });

    it("drops the oldest one when every inactive tab is busy", () => {
        const layout = splitLayoutReducer(full(), { isBusy: () => true, threadId: "new", type: "show" });

        expect(layout.panes[0]?.tabs).not.toContain("t0");
        expect(layout.panes[0]?.tabs.at(-1)).toBe("new");
    });
});

describe("activateTab", () => {
    it("shows the tab and focuses its pane", () => {
        const layout = splitLayoutReducer(
            { focus: 1, panes: [{ active: 0, tabs: ["a", "b"] }, pane("c")], sizes: {} },
            { pane: 0, tab: 1, type: "activateTab" },
        );

        expect(layout.panes[0]).toEqual({ active: 1, tabs: ["a", "b"] });
        expect(layout.focus).toBe(0);
    });

    it("ignores a pane or tab that does not exist", () => {
        const layout = tabbed("a", "b");

        expect(splitLayoutReducer(layout, { pane: 3, tab: 0, type: "activateTab" })).toBe(layout);
        expect(splitLayoutReducer(layout, { pane: 0, tab: 2, type: "activateTab" })).toBe(layout);
        expect(splitLayoutReducer(layout, { pane: 0, tab: -1, type: "activateTab" })).toBe(layout);
    });
});

describe("closeTab", () => {
    const three: SplitLayout = { focus: 0, panes: [{ active: 1, tabs: ["a", "b", "c"] }, pane("d")], sizes: { b: 60, d: 40 } };

    it("closes the active tab and shows its neighbour, moving the pane's width with it", () => {
        const layout = splitLayoutReducer(three, { pane: 0, tab: 1, type: "closeTab" });

        expect(layout.panes[0]).toEqual({ active: 1, tabs: ["a", "c"] });
        expect(layout.sizes).toEqual({ c: 60, d: 40 });
    });

    it("keeps the active chat when a tab before it closes", () => {
        const layout = splitLayoutReducer(three, { pane: 0, tab: 0, type: "closeTab" });

        expect(layout.panes[0]).toEqual({ active: 0, tabs: ["b", "c"] });
    });

    it("keeps the active chat when a tab after it closes", () => {
        const layout = splitLayoutReducer(three, { pane: 0, tab: 2, type: "closeTab" });

        expect(layout.panes[0]).toEqual({ active: 1, tabs: ["a", "b"] });
        expect(layout.sizes).toBe(three.sizes);
    });

    it("closes the pane when its last tab closes", () => {
        const layout = splitLayoutReducer(three, { pane: 1, tab: 0, type: "closeTab" });

        expect(layout.panes).toEqual([three.panes[0]]);
        expect(layout.sizes).toEqual({ b: 60 });
    });

    it("keeps the last pane when its last tab closes", () => {
        const single = tabbed("a");

        expect(splitLayoutReducer(single, { pane: 0, tab: 0, type: "closeTab" })).toBe(single);
    });

    it("leaves focus on the same pane when a tab of another pane closes", () => {
        const layout = splitLayoutReducer({ ...three, focus: 1 }, { pane: 0, tab: 0, type: "closeTab" });

        expect(layout.focus).toBe(1);
    });
});

describe("focus", () => {
    it("moves focus to the pane", () => {
        expect(splitLayoutReducer({ ...opened("a", "b"), focus: 1 }, { index: 0, type: "focus" }).focus).toBe(0);
    });

    it("ignores an index that is not a pane", () => {
        const layout = opened("a", "b");

        expect(splitLayoutReducer(layout, { index: 5, type: "focus" })).toBe(layout);
        expect(splitLayoutReducer(layout, { index: -1, type: "focus" })).toBe(layout);
    });

    it("returns the same layout when the pane already has focus", () => {
        const layout = opened("a", "b");

        expect(splitLayoutReducer(layout, { index: 1, type: "focus" })).toBe(layout);
    });
});

describe("close", () => {
    it("removes the pane and keeps focus on the same chat when a pane before it closes", () => {
        const layout = splitLayoutReducer(opened("a", "b"), { index: 0, type: "close" });

        expect(activeThreadIds(layout)).toEqual(["b"]);
        expect(activeThreadIds(layout)[layout.focus]).toBe("b");
    });

    it("moves focus to the neighbour when the focused pane closes", () => {
        const layout = splitLayoutReducer({ ...opened("a", "b"), focus: 1 }, { index: 1, type: "close" });

        expect(activeThreadIds(layout)).toEqual(["a"]);
        expect(activeThreadIds(layout)[layout.focus]).toBe("a");
    });

    it("focuses the new last pane when the last focused pane closes", () => {
        const layout = splitLayoutReducer(opened("a", "b"), { index: 1, type: "close" });

        expect(activeThreadIds(layout)).toEqual(["a"]);
        expect(layout.focus).toBe(0);
    });

    it("keeps the focused chat when another pane closes", () => {
        const layout = splitLayoutReducer({ ...opened("a", "b"), focus: 0 }, { index: 1, type: "close" });

        expect(activeThreadIds(layout)[layout.focus]).toBe("a");
    });

    it("never closes the last pane", () => {
        const single = opened("a");

        expect(splitLayoutReducer(single, { index: 0, type: "close" })).toBe(single);
    });

    it("drops the closed pane's width", () => {
        const sized = splitLayoutReducer(opened("a", "b"), { sizes: { a: 50, b: 50 }, type: "resize" });

        expect(splitLayoutReducer(sized, { index: 1, type: "close" }).sizes).toEqual({ a: 50 });
    });

    it("ignores an index that is not a pane", () => {
        const layout = opened("a", "b");

        expect(splitLayoutReducer(layout, { index: 4, type: "close" })).toBe(layout);
    });
});

describe("resize", () => {
    it("stores the width of each open pane", () => {
        const layout = splitLayoutReducer(opened("a", "b"), { sizes: { a: 30, b: 70 }, type: "resize" });

        expect(layout.sizes).toEqual({ a: 30, b: 70 });
    });

    it("drops widths of chats that are not panes and values that are not sizes", () => {
        const layout = splitLayoutReducer(opened("a", "b"), { sizes: { a: NaN, b: 70, z: 10 }, type: "resize" });

        expect(layout.sizes).toEqual({ b: 70 });
    });

    it("returns the same layout when nothing changed", () => {
        const sized = splitLayoutReducer(opened("a", "b"), { sizes: { a: 30, b: 70 }, type: "resize" });

        expect(splitLayoutReducer(sized, { sizes: { a: 30, b: 70 }, type: "resize" })).toBe(sized);
    });
});

describe("prune", () => {
    it("drops panes that are not valid and keeps focus on the same chat", () => {
        const layout = splitLayoutReducer({ ...opened("a", "b"), focus: 1 }, { isValid: (id) => id !== "a", type: "prune" });

        expect(activeThreadIds(layout)).toEqual(["b"]);
        expect(activeThreadIds(layout)[layout.focus]).toBe("b");
    });

    it("moves focus to the first pane when the focused chat is dropped", () => {
        const layout = splitLayoutReducer({ ...opened("a", "b"), focus: 1 }, { isValid: (id) => id !== "b", type: "prune" });

        expect(activeThreadIds(layout)).toEqual(["a"]);
        expect(layout.focus).toBe(0);
    });

    it("returns the same layout when every tab is valid", () => {
        const layout = opened("a", "b");

        expect(splitLayoutReducer(layout, { isValid: () => true, type: "prune" })).toBe(layout);
    });

    it("removes a deleted chat from a tab list, keeping the pane and the active chat", () => {
        const layout = splitLayoutReducer(
            { focus: 0, panes: [{ active: 2, tabs: ["a", "b", "c"] }], sizes: { c: 100 } },
            { isValid: (id) => id !== "a", type: "prune" },
        );

        expect(layout.panes).toEqual([{ active: 1, tabs: ["b", "c"] }]);
        expect(layout.sizes).toEqual({ c: 100 });
    });

    it("shows a neighbour when the active tab is deleted, and hands it the pane's width", () => {
        const layout = splitLayoutReducer(
            { focus: 0, panes: [{ active: 1, tabs: ["a", "b", "c"] }], sizes: { b: 100 } },
            { isValid: (id) => id !== "b", type: "prune" },
        );

        expect(layout.panes).toEqual([{ active: 1, tabs: ["a", "c"] }]);
        expect(layout.sizes).toEqual({ c: 100 });
    });

    it("closes a pane whose tabs are all deleted, keeping focus on its surviving pane", () => {
        const layout = splitLayoutReducer(
            { focus: 1, panes: [{ active: 0, tabs: ["a", "b"] }, pane("c")], sizes: {} },
            { isValid: (id) => id === "c", type: "prune" },
        );

        expect(layout.panes).toEqual([pane("c")]);
        expect(layout.focus).toBe(0);
    });
});

describe("parseSplitLayout", () => {
    it("falls back to the empty layout for anything malformed", () => {
        expect(parseSplitLayout(null)).toEqual(initialSplitLayout());
        expect(parseSplitLayout("x")).toEqual(initialSplitLayout());
        expect(parseSplitLayout({ panes: "a" })).toEqual(initialSplitLayout());
        expect(parseSplitLayout({ panes: [{ tabs: "a" }, { tabs: [7, null] }, 3, null, ["a"]] })).toEqual(initialSplitLayout());
    });

    it("migrates the old shape: each id becomes a pane with one tab", () => {
        const layout = parseSplitLayout({ focus: 1, panes: ["a", "b"], sizes: { a: 30, b: 70 } });

        expect(layout).toEqual({ focus: 1, panes: [pane("a"), pane("b")], sizes: { a: 30, b: 70 } });
    });

    it("keeps panes of unique, well-formed ids, at most eight, and a focus that points at one of them", () => {
        const layout = parseSplitLayout({ focus: 9, panes: ["a", "a", "b", 7, "c", "d", "bad id"], sizes: { a: 50, b: -1 } });

        expect(layout.panes).toEqual([pane("a"), pane("b"), pane("c"), pane("d")]);
        expect(layout.focus).toBe(0);
        expect(layout.sizes).toEqual({ a: 50 });
        expect(parseSplitLayout({ panes: Array.from({ length: 12 }, (_, index) => `t${String(index)}`) }).panes).toHaveLength(MAX_SCROLLING_PANES);
    });

    it("reads the current shape", () => {
        const stored = { focus: 1, panes: [{ active: 1, tabs: ["a", "b"] }, pane("c")], sizes: { b: 40, c: 60 } };

        expect(parseSplitLayout(stored)).toEqual(stored);
    });

    it("reads a mix of both shapes, element by element", () => {
        expect(parseSplitLayout({ panes: ["a", { active: 0, tabs: ["b", "c"] }] }).panes).toEqual([pane("a"), pane("b", "c")]);
    });

    it("drops an id that an earlier pane or tab already holds, across all tabs", () => {
        const layout = parseSplitLayout({ panes: [{ active: 0, tabs: ["a", "b", "a"] }, { active: 0, tabs: ["b", "c"] }, "a"] });

        expect(layout.panes).toEqual([pane("a", "b"), pane("c")]);
    });

    it("keeps the focus on the same pane when a pane before it is dropped", () => {
        const layout = parseSplitLayout({ focus: 2, panes: [{ tabs: [] }, pane("a"), pane("b")] });

        expect(layout.panes).toEqual([pane("a"), pane("b")]);
        expect(layout.focus).toBe(1);
    });

    it("caps the tabs of a pane and falls back to the first tab when the active one is cut", () => {
        const ids = Array.from({ length: MAX_TABS + 4 }, (_, i) => `t${i}`);
        const layout = parseSplitLayout({ panes: [{ active: MAX_TABS + 2, tabs: ids }] });

        expect(layout.panes[0]?.tabs).toEqual(ids.slice(0, MAX_TABS));
        expect(layout.panes[0]?.active).toBe(0);
    });

    it("follows the active chat by identity when invalid ids are dropped before it", () => {
        const layout = parseSplitLayout({ panes: [{ active: 2, tabs: ["bad id", "a", "b"] }] });

        expect(layout.panes).toEqual([{ active: 1, tabs: ["a", "b"] }]);
    });

    it("falls back to the first tab for an active index that points at nothing", () => {
        expect(parseSplitLayout({ panes: [{ active: 9, tabs: ["a", "b"] }] }).panes[0]?.active).toBe(0);
        expect(parseSplitLayout({ panes: [{ active: "1", tabs: ["a", "b"] }] }).panes[0]?.active).toBe(0);
    });

    it("keeps only the width of each pane's active chat", () => {
        const layout = parseSplitLayout({ panes: [{ active: 1, tabs: ["a", "b"] }], sizes: { a: 30, b: 70 } });

        expect(layout.sizes).toEqual({ b: 70 });
    });
});

describe("composer drafts", () => {
    it("takes back what was saved, once", () => {
        clearComposerDrafts();
        saveComposerDraft("a", { composerText: "hello" });

        expect(takeComposerDraftState("a").composerText).toBe("hello");
        expect(takeComposerDraftState("a").composerText).toBe("");
    });

    it("keeps a draft per chat", () => {
        clearComposerDrafts();
        saveComposerDraft("a", { composerText: "one" });
        saveComposerDraft("b", { composerText: "two" });

        expect(takeComposerDraftState("b").composerText).toBe("two");
        expect(takeComposerDraftState("a").composerText).toBe("one");
    });

    it("forgets a draft that was saved empty", () => {
        clearComposerDrafts();
        saveComposerDraft("a", { composerText: "text" });
        saveComposerDraft("a", { composerText: "" });

        expect(takeComposerDraftState("a").composerText).toBe("");
    });

    it("keeps attachments and references per chat", () => {
        clearComposerDrafts();

        const attachment = { file: new File([], "a.png"), id: "att-1", name: "a.png", status: "complete", type: "image" } as PendingAttachment;
        const reference = { id: "ref-1" } as ReferenceSelection;

        saveComposerDraft("a", { attachedReferences: [reference], composerAttachments: [attachment], composerText: "" });
        saveComposerDraft("b", { composerText: "just text" });

        expect(takeComposerDraftState("b")).toEqual({ attachedReferences: [], composerAttachments: [], composerText: "just text" });
        expect(takeComposerDraftState("a")).toEqual({ attachedReferences: [reference], composerAttachments: [attachment], composerText: "" });
        expect(takeComposerDraftState("a").composerAttachments).toEqual([]);
    });

    it("forgets a draft with no text, attachments or references", () => {
        clearComposerDrafts();
        saveComposerDraft("a", { attachedReferences: [], composerAttachments: [], composerText: "" });

        expect(takeComposerDraftState("a")).toEqual({ attachedReferences: [], composerAttachments: [], composerText: "" });
    });

    it("keeps the set of parked thread ids in step with save, take and clear", () => {
        const parked = () => [...useParkedDraftStore.getState().threadIds].toSorted((a, b) => a.localeCompare(b));

        clearComposerDrafts();
        saveComposerDraft("a", { composerText: "one" });
        saveComposerDraft("b", { composerText: "two" });

        expect(parked()).toEqual(["a", "b"]);

        saveComposerDraft("a", { composerText: "" });

        expect(parked()).toEqual(["b"]);

        takeComposerDraftState("b");

        expect(parked()).toEqual([]);

        saveComposerDraft("c", { composerText: "three" });
        clearComposerDrafts();

        expect(parked()).toEqual([]);
    });
});

describe("opening a pane keeps the widths already chosen (#6)", () => {
    it("rebalances the open panes' widths to make room, keeping their proportions", () => {
        const layout: SplitLayout = { focus: 1, panes: [pane("a"), pane("b")], sizes: { a: 60, b: 40 } };

        const next = splitLayoutReducer(layout, { threadId: "c", type: "openBeside" });

        expect(next.sizes.a).toBeCloseTo(40);
        expect(next.sizes.b).toBeCloseTo(26.67, 1);
        expect(next.sizes.c).toBeCloseTo(33.33, 1);
        expect((next.sizes.a ?? 0) / (next.sizes.b ?? 1)).toBeCloseTo(60 / 40);
    });

    it("sets no widths when an open pane has none, so the panes share the space", () => {
        const layout: SplitLayout = { focus: 0, panes: [pane("a"), pane("b")], sizes: { a: 60 } };

        expect(splitLayoutReducer(layout, { threadId: "c", type: "openBeside" }).sizes).toEqual({});
    });
});

describe("openBeside", () => {
    it("adds the chat as the pane right after the focused one, and focuses it", () => {
        const layout = splitLayoutReducer({ ...opened("a", "b"), focus: 0 }, { threadId: "c", type: "openBeside" });

        expect(activeThreadIds(layout)).toEqual(["a", "c", "b"]);
        expect(layout.focus).toBe(1);
    });

    it("starts the layout with the chat when there are no panes", () => {
        expect(splitLayoutReducer(initialSplitLayout(), { threadId: "a", type: "openBeside" })).toEqual({ focus: 0, panes: [pane("a")], sizes: {} });
    });

    it("places the chat beside the pane it was opened from, even when another pane is focused", () => {
        const layout = splitLayoutReducer({ ...opened("a", "b"), focus: 1 }, { after: "a", threadId: "c", type: "openBeside" });

        expect(activeThreadIds(layout)).toEqual(["a", "c", "b"]);
        expect(layout.focus).toBe(1);
    });

    it("falls back to the focused pane when the pane it was opened from is not open", () => {
        const layout = splitLayoutReducer({ ...opened("a", "b"), focus: 0 }, { after: "z", threadId: "c", type: "openBeside" });

        expect(activeThreadIds(layout)).toEqual(["a", "c", "b"]);
    });

    it("only focuses a chat that is already open, without moving it", () => {
        const layout = splitLayoutReducer(opened("a", "b"), { threadId: "b", type: "openBeside" });

        expect(activeThreadIds(layout)).toEqual(["a", "b"]);
        expect(layout.focus).toBe(1);
    });

    it("refuses a fourth pane and returns the same layout", () => {
        const full = opened("a", "b", "c");

        expect(splitLayoutReducer(full, { threadId: "d", type: "openBeside" })).toBe(full);
    });

    it("moves a chat that is only a background tab out into a new pane beside the focused one", () => {
        // Open S, then navigate back to A in the same pane: S is a background tab of pane 0.
        const layout = splitLayoutReducer({ focus: 0, panes: [{ active: 0, tabs: ["a", "s"] }], sizes: {} }, { threadId: "s", type: "openBeside" });

        expect(layout.panes).toEqual([pane("a"), pane("s")]);
        expect(layout.focus).toBe(1);
    });

    it("keeps the holder's active chat when a background tab before it moves out", () => {
        const layout = splitLayoutReducer({ focus: 0, panes: [{ active: 2, tabs: ["s", "x", "a"] }], sizes: {} }, { threadId: "s", type: "openBeside" });

        expect(layout.panes).toEqual([{ active: 1, tabs: ["x", "a"] }, pane("s")]);
    });

    it("brings a background tab into view in its own pane when every pane is taken", () => {
        const full: SplitLayout = { focus: 1, panes: [{ active: 0, tabs: ["a", "s"] }, pane("b"), pane("c")], sizes: {} };
        const layout = splitLayoutReducer(full, { threadId: "s", type: "openBeside" });

        expect(layout.panes[0]).toEqual({ active: 1, tabs: ["a", "s"] });
        expect(layout.panes).toHaveLength(MAX_PANES);
        expect(layout.focus).toBe(0);
    });

    it("still refuses a chat that is not open when every pane is taken", () => {
        const full = opened("a", "b", "c");

        expect(splitLayoutReducer(full, { threadId: "z", type: "openBeside" })).toBe(full);
    });

    it("only focuses a chat that is a pane's active tab", () => {
        const layout = splitLayoutReducer({ focus: 0, panes: [pane("a"), { active: 1, tabs: ["x", "s"] }], sizes: {} }, { threadId: "s", type: "openBeside" });

        expect(layout.panes).toHaveLength(2);
        expect(layout.focus).toBe(1);
    });
});

describe("scrolling panes", () => {
    const beside = (layout: SplitLayout, threadId: string) => splitLayoutReducer(layout, { maxPanes: MAX_SCROLLING_PANES, threadId, type: "openBeside" });
    const eight = (): SplitLayout => {
        let layout = initialSplitLayout();

        for (const id of ["a", "b", "c", "d", "e", "f", "g", "h"]) {
            layout = beside(layout, id);
        }

        return layout;
    };
    const widthOf = (layout: SplitLayout, index: number) => layout.panes[index]?.width;

    it("holds eight panes, and refuses a ninth", () => {
        const layout = eight();

        expect(activeThreadIds(layout)).toEqual(["a", "b", "c", "d", "e", "f", "g", "h"]);
        expect(beside(layout, "i")).toBe(layout);
    });

    it("keeps the panes past three when a saved layout is read, and adds none without scrolling", () => {
        const read = parseSplitLayout(eight());

        expect(read.panes).toHaveLength(8);
        expect(splitLayoutReducer(read, { threadId: "i", type: "openBeside" })).toBe(read);
    });

    it("sets one pane's width within its limits, and leaves the others alone", () => {
        const layout = splitLayoutReducer(opened("a", "b"), { index: 0, type: "setWidth", width: 700.4 });

        expect(layout.panes).toEqual([{ ...pane("a"), width: 700 }, pane("b")]);
        expect(widthOf(splitLayoutReducer(layout, { index: 0, type: "setWidth", width: 10 }), 0)).toBe(MIN_PANE_PX);
        expect(widthOf(splitLayoutReducer(layout, { index: 0, type: "setWidth", width: 1e6 }), 0)).toBe(MAX_PANE_PX);
        expect(widthOf(splitLayoutReducer(layout, { index: 0, type: "setWidth", width: NaN }), 0)).toBe(DEFAULT_PANE_PX);
        // Nothing to save when nothing changes, or there is no such pane.
        expect(splitLayoutReducer(layout, { index: 0, type: "setWidth", width: 700 })).toBe(layout);
        expect(splitLayoutReducer(layout, { index: 5, type: "setWidth", width: 700 })).toBe(layout);
    });

    it("keeps a pane's width while its tabs come and go, and forgets it with the pane", () => {
        let layout = splitLayoutReducer(opened("a", "b"), { index: 0, type: "setWidth", width: 700 });

        layout = splitLayoutReducer(splitLayoutReducer(layout, { index: 0, type: "focus" }), { threadId: "c", type: "open" });

        expect(layout.panes[0]).toEqual({ active: 1, tabs: ["a", "c"], width: 700 });

        // A background tab moves out into a pane of its own: the one it leaves keeps its width.
        expect(widthOf(beside(layout, "a"), 0)).toBe(700);
        expect(widthOf(splitLayoutReducer(layout, { isValid: (id) => id !== "c", type: "prune" }), 0)).toBe(700);

        layout = splitLayoutReducer(layout, { pane: 0, tab: 1, type: "closeTab" });

        expect(layout.panes[0]).toEqual({ ...pane("a"), width: 700 });
        expect(splitLayoutReducer(layout, { index: 0, type: "close" }).panes).toEqual([pane("b")]);
    });

    it("reads a saved width, clamped, and drops one that is no number", () => {
        const read = parseSplitLayout({
            focus: 0,
            panes: [
                { ...pane("a"), width: 700 },
                { ...pane("b"), width: 5 },
                { ...pane("c"), width: "wide" },
            ],
            sizes: {},
        });

        expect(read.panes).toEqual([{ ...pane("a"), width: 700 }, { ...pane("b"), width: MIN_PANE_PX }, pane("c")]);
    });
});
