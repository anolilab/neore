import { create } from "zustand";

import type { SyncStatus } from "../utils/sync-engine";

/** Where the open workflow's save stands, for the screen. The engine writes it; nothing else does. */
export const SAVED: SyncStatus = { attempt: 0, conflicts: [], phase: "saved", retryAt: null };

export const useSyncStore = create<{ reset: () => void; set: (status: SyncStatus) => void; status: SyncStatus }>()((set) => {
    return { reset: () => set({ status: SAVED }), set: (status) => set({ status }), status: SAVED };
});
