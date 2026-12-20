import { create } from "zustand";

/** The collection dialogs, opened from a header's menu, a chat's menu or the selection bar and shown once by the list. */
export type CollectionDialog =
    | { addThreadIds: string[]; kind: "create" }
    | { collectionId: string; kind: "archive" }
    | { collectionId: string; kind: "delete" }
    | { collectionId: string; kind: "rename" }
    | { collectionId: string; kind: "snooze" };

interface CollectionDialogStore {
    close: () => void;
    dialog: CollectionDialog | null;
    open: (dialog: CollectionDialog) => void;
}

export const useCollectionDialogStore = create<CollectionDialogStore>()((set) => {
    return {
        close: () => set({ dialog: null }),
        dialog: null,
        open: (dialog) => set({ dialog }),
    };
});
