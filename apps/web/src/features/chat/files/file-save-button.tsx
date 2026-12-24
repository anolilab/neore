import { useLingui } from "@lingui/react/macro";
import { Download, Loader2 } from "lucide-react";
import type { FC } from "react";
import { useRef, useState } from "react";

import { saveBlob } from "@/lib/download";
import { supportsHostFileSave } from "@/lib/native/device-bridge";
import { showError } from "@/lib/toast";

import { attempt, useFilesClient } from "./files-client";
import { baseName } from "./files-model";

interface FileSaveButtonProps {
    className?: string;
    rel: string;
    threadId: string;
}

/**
 * Saves a copy of the open file where the person chooses. The whole file is read again for it: the view stops at the first part of a
 * long text and never holds a binary file. The bytes go into one download and are dropped. Absent in an app too old to hand over a
 * whole file.
 */
const FileSaveButton: FC<FileSaveButtonProps> = ({ className, rel, threadId }) => {
    const { t } = useLingui();
    const client = useFilesClient(threadId);
    const [isSaving, setIsSaving] = useState(false);
    // A second press while the first read is on its way would save twice; state is a render late.
    const isSavingRef = useRef(false);

    if (!supportsHostFileSave()) {
        return null;
    }

    const save = async (): Promise<void> => {
        if (isSavingRef.current) {
            return;
        }

        isSavingRef.current = true;
        setIsSaving(true);

        const result = await attempt(async () => await client.save(rel));

        isSavingRef.current = false;
        setIsSaving(false);

        if (result.value?.bytes) {
            saveBlob(new Blob([result.value.bytes as BlobPart]), baseName(rel));
        } else if (result.value?.refused === "too_large") {
            showError(t`This file is too large to save from here. Copy it from the folder on your computer.`);
        } else {
            showError(t`This file could not be saved.`);
        }
    };

    return (
        <button aria-disabled={isSaving} aria-label={isSaving ? t`Saving a copy…` : t`Save a copy`} className={className} onClick={save} type="button">
            {isSaving ? <Loader2 aria-hidden="true" className="size-4 animate-spin" /> : <Download aria-hidden="true" className="size-4" />}
        </button>
    );
};

export default FileSaveButton;
