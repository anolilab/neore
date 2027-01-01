import { create } from "zustand";

interface FeedbackStore {
    /** Stays set after the first open, so a close keeps the draft (text, kind, images) for the next one. */
    hasOpened: boolean;
    isOpen: boolean;
    open: () => void;
    setOpen: (isOpen: boolean) => void;
}

const useFeedbackStore = create<FeedbackStore>((set) => {
    return {
        hasOpened: false,
        isOpen: false,
        open: () => set({ hasOpened: true, isOpen: true }),
        setOpen: (isOpen) => set({ isOpen }),
    };
});

export default useFeedbackStore;
