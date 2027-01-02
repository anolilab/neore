"use client";

/**
 * The uploads of knowledge files too large for the vault. Each reports how far it is and can be cancelled; closing the settings
 * tab cancels those still sending, so none runs on unseen and a second drop does not send the same file twice.
 */
import { useLingui } from "@lingui/react/macro";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";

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
    finalize: (uploadId: string) => Promise<void>;
    onProgress: (percent: number) => void;
    /** Every byte is with the server: a cancel is too late from here. */
    onSent: () => void;
    signal: AbortSignal;
}

/** Sends one file and files it, unless `signal` ends it first: `false` then, and nothing is finalized. */
const sendUnlessCancelled = async (file: File, { finalize, onProgress, onSent, signal }: SendOptions): Promise<boolean> => {
    try {
        const uploadId = await uploadFile(file, { contentType: uploadContentType(file), onProgress, purpose: "knowledge", signal });

        // The last byte can beat a cancel: nothing is filed then either.
        if (signal.aborted) {
            return false;
        }

        onSent();
        await finalize(uploadId);

        return true;
    } catch (error) {
        if (signal.aborted) {
            return false;
        }

        throw error;
    }
};

const useLargeKnowledgeUploads = () => {
    const { t } = useLingui();
    const [uploads, setUploads] = useState<LargeKnowledgeUpload[]>([]);
    const cancels = useRef(new Map<number, () => void>());
    const lastId = useRef(0);

    useEffect(() => {
        const running = cancels.current;

        return () => {
            for (const cancel of running.values()) {
                cancel();
            }
        };
    }, []);

    /** Resolves `false` for a cancelled upload, which has said so itself. */
    const send = useCallback(
        async (file: File, finalize: SendOptions["finalize"]): Promise<boolean> => {
            const controller = new AbortController();
            const { name } = file;
            const cancelled = t`Cancelled the upload of ${name}`;

            lastId.current += 1;

            const id = lastId.current;
            const leave = () => {
                cancels.current.delete(id);
                setUploads((current) => current.filter((upload) => upload.id !== id));
            };
            const cancel = () => {
                controller.abort();
                leave();
                toast.info(cancelled);
            };

            cancels.current.set(id, cancel);
            setUploads((current) => [...current, { cancel, id, name, percent: 0 }]);

            return await sendUnlessCancelled(file, {
                finalize,
                onProgress: (percent) => {
                    setUploads((current) => current.map((upload) => (upload.id === id ? { ...upload, percent } : upload)));
                },
                onSent: leave,
                signal: controller.signal,
            }).finally(leave);
        },
        [t],
    );

    return { send, uploads };
};

export default useLargeKnowledgeUploads;
