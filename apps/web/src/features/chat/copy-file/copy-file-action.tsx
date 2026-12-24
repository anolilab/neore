import type { FileActionProps, RenderFileAction } from "@neore/chat-ui/chat/file-action-context";
import type { FC } from "react";
import { lazy, Suspense } from "react";

import { retryChunk } from "@/lib/native/shell-chunk";
import { useNativeCapability } from "@/lib/native/use-native-capability";

const NoButton: FC<FileActionProps> = () => null;

// Shell-only, so off the browser's first load. A chunk that never loads hides the action rather than breaking the chat.
const LazyCopyFileButton = lazy(async () => {
    try {
        return await retryChunk(async () => await import("./copy-file-button"));
    } catch {
        return { default: NoButton };
    }
});

const renderCopyFile: RenderFileAction = (props) => (
    <Suspense fallback={null}>
        <LazyCopyFileButton {...props} />
    </Suspense>
);

/** The "Copy file" action where the desktop shell can do it, else `null`: a browser gets no extra markup. */
export const useCopyFileAction = (): RenderFileAction | null => (useNativeCapability("copy-file") ? renderCopyFile : null);
