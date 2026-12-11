import { create } from "zustand";

interface SidebarThreadOrderStore {
    /** Drops `order` when it is still the published one: a second copy of the list that mounted since keeps its own. */
    clearOrder: (order: ReadonlyArray<string>) => void;
    /** The visible thread ids in the sidebar's order, as the list shows them now. Empty while no list is mounted. */
    order: ReadonlyArray<string>;
    setOrder: (order: ReadonlyArray<string>) => void;
}

/**
 * The sidebar's thread order as plain ids, published by the list (`hierarchical-thread-list.tsx`) for the commands that move
 * between threads from elsewhere, such as the composer's "send and next thread". Read it with `getState()` when the key is pressed.
 */
export const useSidebarThreadOrderStore = create<SidebarThreadOrderStore>()((set, get) => {
    return {
        clearOrder: (order) => {
            if (get().order === order) {
                set({ order: [] });
            }
        },
        order: [],
        setOrder: (order) => {
            set({ order });
        },
    };
});
