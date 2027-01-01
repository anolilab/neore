import { create } from "zustand";
import { persist } from "zustand/middleware";

import type { NavPlace } from "@/features/layout/lib/nav-places";

interface LastPageStore {
    /** The page last opened in each place with tabs, by the place's id. */
    lastPages: Partial<Record<NavPlace["id"], string>>;
    setLastPage: (place: NavPlace["id"], page: string) => void;
}

/** So Library opens where the person left it. In this browser only. */
const useLastPageStore = create<LastPageStore>()(
    persist(
        (set) => {
            return {
                lastPages: {},
                setLastPage: (place, page) => {
                    set((state) => (state.lastPages[place] === page ? state : { lastPages: { ...state.lastPages, [place]: page } }));
                },
            };
        },
        { name: "neore-last-page" },
    ),
);

export default useLastPageStore;
