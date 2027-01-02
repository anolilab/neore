/**
 * The end of a session for the large knowledge uploads. Apart from their store, so the root layout can cancel them without putting
 * the store, the upload client or its toast on the first load; the store registers as it starts an upload, and before then none is running.
 */
const store: { cancelAll?: () => void } = {};

export const registerLargeUploadStore = (cancelAll: () => void): void => {
    store.cancelAll = cancelAll;
};

/** Sign-out, account switch, an ended session: every running upload stops, and says nothing, as its file's name is that account's. */
export const cancelLargeKnowledgeUploads = (): void => {
    store.cancelAll?.();
};
