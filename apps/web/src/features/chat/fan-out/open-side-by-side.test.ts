/** With the real layout store and reducer: what the person sees depends on the order in which the split view and this open the chats. */
import { beforeEach, describe, expect, it } from "vitest";

import type { SplitLayout } from "@/features/chat/split/split-layout";
import { activeThreadIds, focusedThreadIdOf } from "@/features/chat/split/split-layout";
import { useSplitLayoutStore } from "@/features/chat/split/split-layout-store";
import { useUIStateStore } from "@/features/layout/stores/ui-state-store";

import { openSideBySide } from "./open-side-by-side";

const CHATS = ["t1", "t2", "t3"] as const;

/** A layout saved by an earlier visit, not read yet, as it is when somebody sends from `/chat`. */
const saved = async (...panes: string[][]): Promise<void> => {
    const layout: SplitLayout = {
        focus: Math.max(0, panes.length - 1),
        panes: panes.map((tabs) => {
            return { active: 0, tabs };
        }),
        sizes: {},
    };

    localStorage.setItem("chat-split-layout", JSON.stringify({ state: { layout }, version: 2 }));
    await useSplitLayoutStore.persist.rehydrate();
};

/** What `ChatSplitView` does once the route names the first chat. */
const splitViewMounts = (): void => useSplitLayoutStore.getState().dispatch({ threadId: "t1", type: "show" });

const layout = (): SplitLayout => useSplitLayoutStore.getState().layout;

beforeEach(async () => {
    useUIStateStore.getState().setUserPreferences({ scrollingPanes: false, splitViewEnabled: true });
    await saved();
});

describe(openSideBySide, () => {
    it.each([
        ["two chats", CHATS.slice(0, 2)],
        ["three chats", CHATS],
    ])("gives each of %s a pane of its own, in order, with the first one focused", async (_name, chats) => {
        await expect(openSideBySide(chats as [string, ...string[]])).resolves.toBe(true);
        splitViewMounts();

        expect(layout().panes.map(({ tabs }) => tabs)).toStrictEqual(chats.map((id) => [id]));
        expect(focusedThreadIdOf(layout())).toBe("t1");
    });

    it("shows them beside each other when a pane was open before, whose chat stays a tab", async () => {
        await saved(["old"]);
        await expect(openSideBySide(CHATS)).resolves.toBe(true);
        splitViewMounts();

        expect(activeThreadIds(layout())).toStrictEqual(["t1", "t2", "t3"]);
        expect(layout().panes[0]?.tabs).toStrictEqual(["old", "t1"]);
    });

    it("says so when there is no room for all of them, closes nothing, and shows the first", async () => {
        await saved(["old-1"], ["old-2"]);
        await expect(openSideBySide(CHATS)).resolves.toBe(false);
        splitViewMounts();

        expect(layout().panes.flatMap(({ tabs }) => tabs)).toStrictEqual(["old-1", "old-2", "t1", "t2"]);
        expect(focusedThreadIdOf(layout())).toBe("t1");
    });
});
