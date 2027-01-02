"use client";

/** The large knowledge uploads for a component (`stores/large-knowledge-upload-store.tsx`, which runs them). */
import { useLingui } from "@lingui/react/macro";
import { useCallback } from "react";

import { sendLargeKnowledgeUpload, useLargeUploadList } from "@/features/knowledge/stores/large-knowledge-upload-store";

const useLargeKnowledgeUploads = () => {
    const { t } = useLingui();
    const uploads = useLargeUploadList();

    /** Resolves `false` for a cancelled upload, which has said what there is to say. */
    const send = useCallback(
        async (file: File, finalize: (uploadId: string) => Promise<void>): Promise<boolean> => {
            const { name } = file;

            return await sendLargeKnowledgeUpload(file, { cancelledMessage: t`Cancelled the upload of ${name}`, finalize });
        },
        [t],
    );

    return { send, uploads };
};

export default useLargeKnowledgeUploads;
