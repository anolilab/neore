import { create } from "zustand";

/** The tray element of each chat whose composer is on the page. A chat without one shows its requests in the transcript. */
export const useRequestTrayStore = create<{
    close: (threadId: string, element: HTMLElement) => void;
    open: (threadId: string, element: HTMLElement) => void;
    trays: Readonly<Record<string, HTMLElement>>;
}>()((set, get) => {
    return {
        close: (threadId, element) => {
            // Moving the focus between split panes mounts the next composer before the last one is gone: only its own tray goes.
            if (get().trays[threadId] !== element) {
                return;
            }

            const others = Object.entries(get().trays).filter(([id]) => id !== threadId);

            set({ trays: Object.fromEntries(others) });
        },
        open: (threadId, element) => {
            set({ trays: { ...get().trays, [threadId]: element } });
        },
        trays: {},
    };
});
