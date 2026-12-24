import { useLingui } from "@lingui/react/macro";
import type { FileActionProps } from "@neore/chat-ui/chat/file-action-context";
import { Button } from "@neore/ui/components/button";
import cn from "@neore/ui/utils/cn";
import { ClipboardCopyIcon, Loader2Icon } from "lucide-react";
import type { FC } from "react";
import { useState } from "react";

import { copyableFileUrl, copyNativeFile } from "@/lib/native/copy-file";
import { showError, showSuccess } from "@/lib/toast";

/** Puts the file itself on the computer's clipboard, so it pastes into another app. Desktop shell only. */
const CopyFileButton: FC<FileActionProps> = ({ className, filename, showLabel = false, url }) => {
    const { t } = useLingui();
    const [isCopying, setIsCopying] = useState(false);
    const source = copyableFileUrl(url);

    if (source === undefined) {
        return null;
    }

    const label = filename ? t`Copy file ${filename}` : t`Copy file`;

    const copy = async (): Promise<void> => {
        setIsCopying(true);

        const result = await copyNativeFile({ name: filename ?? "", url: source });

        setIsCopying(false);

        // `superseded` says nothing: the newer copy reports for itself.
        switch (result) {
            case "copied": {
                showSuccess(t`File copied`);
                break;
            }

            case "failed": {
                showError(t`Could not copy the file.`);
                break;
            }

            case "too-large": {
                showError(t`This file is too large to copy.`);
                break;
            }

            default: {
                break;
            }
        }
    };

    return (
        <Button
            aria-busy={isCopying}
            aria-label={label}
            className={cn(className)}
            disabled={isCopying}
            onClick={() => {
                // It does not reject: `copyNativeFile` answers every failure.
                copy().catch(() => undefined);
            }}
            size={showLabel ? "sm" : "icon-sm"}
            title={t`Copy file`}
            type="button"
            variant="ghost"
        >
            {isCopying ? <Loader2Icon aria-hidden="true" className="size-4 animate-spin" /> : <ClipboardCopyIcon aria-hidden="true" className="size-4" />}
            {showLabel && t`Copy file`}
        </Button>
    );
};

export default CopyFileButton;
