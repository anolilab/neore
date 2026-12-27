import { create } from "zustand";
import { persist } from "zustand/middleware";

interface DiffViewState {
    /** The files stand under headings by kind (code, tests, docs, …) instead of in the host's order. */
    groupByKind: boolean;
    /** Leaves out the files the reviewer has marked viewed. */
    hideViewed: boolean;
    setGroupByKind: (group: boolean) => void;
    setHideViewed: (hide: boolean) => void;
    setSideBySide: (sideBySide: boolean) => void;
    setWrapLines: (wrap: boolean) => void;
    /** The old file beside the new one. Only a choice: a narrow list still shows one column (`useIsSideBySide`). */
    sideBySide: boolean;
    /** Long lines break instead of scrolling sideways. */
    wrapLines: boolean;
}

/** How Develop shows diffs, kept in this browser. */
export const useDiffViewStore = create<DiffViewState>()(
    persist(
        (set) => {
            return {
                groupByKind: true,
                hideViewed: false,
                setGroupByKind: (groupByKind) => set({ groupByKind }),
                setHideViewed: (hideViewed) => set({ hideViewed }),
                setSideBySide: (sideBySide) => set({ sideBySide }),
                setWrapLines: (wrapLines) => set({ wrapLines }),
                sideBySide: false,
                wrapLines: false,
            };
        },
        { name: "develop-diff-view" },
    ),
);
