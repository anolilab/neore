"use client";

/**
 * The uploads of knowledge files too large for the vault. They live here, not in the Settings page that started them, so closing
 * Settings or changing its tab leaves them running. While no page lists them, a toast does.
 */
import { Trans } from "@lingui/react/macro";
import { useSyncExternalStore } from "react";
import { toast } from "sonner";

import KnowledgeUploadList from "@/features/knowledge/components/knowledge-upload-list";
import { registerLargeUploadStore } from "@/features/knowledge/lib/large-upload-session";
import { uploadContentType } from "@/lib/upload/upload-accept";
import { uploadFile } from "@/lib/upload/upload-file";

export interface LargeKnowledgeUpload {
    cancel: () => void;
    id: number;
    name: string;
    /** Whole percent the server has acknowledged. */
    percent: number;
}

interface SendOptions {
    /** Said when the person cancels, in their language: this module has none. */
    cancelledMessage: string;
    finalize: (uploadId: string) => Promise<void>;
}

interface State {
    /** The person closed the toast: it stays away until the list is empty, or a page has listed it. */
    closed: boolean;
    lastId: number;
    listsInPage: number;
    toastedCount: number;
    toastId?: number | string;
    uploads: ReadonlyArray<LargeKnowledgeUpload>;
}

const NONE: ReadonlyArray<LargeKnowledgeUpload> = [];
const listeners = new Set<() => void>();
// Every upload not settled yet, one being finalized too: the session's end aborts them all.
const running = new Set<AbortController>();
const state: State = {
    closed: false,
    lastId: 0,
    listsInPage: 0,
    toastedCount: 0,
    uploads: NONE,
};

const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);

    return () => {
        listeners.delete(listener);
    };
};

const getUploads = (): ReadonlyArray<LargeKnowledgeUpload> => state.uploads;

export const useLargeUploadList = (): ReadonlyArray<LargeKnowledgeUpload> => useSyncExternalStore(subscribe, getUploads, () => NONE);

const ToastedUploads = () => {
    const uploads = useLargeUploadList();

    return <KnowledgeUploadList className="max-h-60 w-full overflow-y-auto" uploads={uploads} />;
};

const syncToast = (): void => {
    const count = state.listsInPage === 0 ? state.uploads.length : 0;

    // Published again only when a row comes or goes: the toaster measures the card then.
    if (count === state.toastedCount) {
        return;
    }

    state.toastedCount = count;

    if (count === 0) {
        toast.dismiss(state.toastId);
        state.toastId = undefined;
        state.closed = false;

        return;
    }

    if (state.closed) {
        return;
    }

    state.toastId = toast(<Trans>Uploading to your knowledge base</Trans>, {
        // It can be closed, as it lies over the message box on a phone; that ends no upload.
        description: <ToastedUploads />,
        duration: Infinity,
        // The toaster says this of a dismissal from here too, by when `toastId` no longer names that toast.
        onDismiss: ({ id }) => {
            if (id === state.toastId) {
                state.closed = true;
            }
        },
        ...(state.toastId !== undefined && { id: state.toastId }),
    });
};

const change = (uploads: ReadonlyArray<LargeKnowledgeUpload>): void => {
    state.uploads = uploads;

    for (const listener of listeners) {
        listener();
    }

    syncToast();
};

/** A page that lists the uploads calls this while it does; the toast stays away meanwhile. Returns the release. */
export const showUploadsInPage = (): (() => void) => {
    state.listsInPage += 1;
    syncToast();

    return () => {
        state.listsInPage -= 1;
        syncToast();
    };
};

/** The session's end (`lib/large-upload-session.ts`). */
const cancelAll = (): void => {
    for (const controller of running) {
        controller.abort();
    }

    running.clear();
    change(NONE);
};

interface TransferOptions {
    finalize: SendOptions["finalize"];
    onProgress: (percent: number) => void;
    /** Every byte is with the server: a cancel is too late from here. */
    onSent: () => void;
    signal: AbortSignal;
}

/** Sends one file and files it, unless `signal` ends it first: `false` then. */
const sendUnlessCancelled = async (file: File, { finalize, onProgress, onSent, signal }: TransferOptions): Promise<boolean> => {
    try {
        const uploadId = await uploadFile(file, { contentType: uploadContentType(file), onProgress, purpose: "knowledge", signal });

        // The last byte can beat a cancel: nothing is filed then either.
        if (signal.aborted) {
            return false;
        }

        onSent();
        await finalize(uploadId);

        // Aborted since is the session's end: whoever comes next is not told the file's name.
        return !signal.aborted;
    } catch (error) {
        if (signal.aborted) {
            return false;
        }

        throw error;
    }
};

/** Resolves `false` for a cancelled upload, which has said what there is to say. */
export const sendLargeKnowledgeUpload = async (file: File, { cancelledMessage, finalize }: SendOptions): Promise<boolean> => {
    const controller = new AbortController();

    state.lastId += 1;

    const id = state.lastId;
    const leave = () => {
        if (state.uploads.some((upload) => upload.id === id)) {
            change(state.uploads.filter((upload) => upload.id !== id));
        }
    };
    const cancel = () => {
        controller.abort();
        leave();
        toast.info(cancelledMessage);
    };

    registerLargeUploadStore(cancelAll);
    running.add(controller);
    change([...state.uploads, { cancel, id, name: file.name, percent: 0 }]);

    return await sendUnlessCancelled(file, {
        finalize,
        onProgress: (percent) => {
            change(state.uploads.map((upload) => (upload.id === id ? { ...upload, percent } : upload)));
        },
        onSent: leave,
        signal: controller.signal,
    }).finally(() => {
        running.delete(controller);
        leave();
    });
};
