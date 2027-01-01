import { create } from "zustand";

interface NotificationSheetStore {
    close: () => void;
    isOpen: boolean;
    open: () => void;
}

/** The phone's sheet of notifications. The menu that opens it closes at once, so it cannot hold this itself. */
const useNotificationSheetStore = create<NotificationSheetStore>((set) => {
    return {
        close: () => set({ isOpen: false }),
        isOpen: false,
        open: () => set({ isOpen: true }),
    };
});

export default useNotificationSheetStore;
