import { create } from "zustand";
import { persist } from "zustand/middleware";

interface DiffViewState {
    /** Leaves out the files the reviewer has marked viewed. */
    hideViewed: boolean;
    setHideViewed: (hide: boolean) => void;
    setWrapLines: (wrap: boolean) => void;
    /** Long lines break instead of scrolling sideways. */
    wrapLines: boolean;
}

/** How Develop shows diffs, kept in this browser. */
export const useDiffViewStore = create<DiffViewState>()(
    persist(
        (set) => {
            return {
                hideViewed: false,
                setHideViewed: (hideViewed) => set({ hideViewed }),
                setWrapLines: (wrapLines) => set({ wrapLines }),
                wrapLines: false,
            };
        },
        { name: "develop-diff-view" },
    ),
);
