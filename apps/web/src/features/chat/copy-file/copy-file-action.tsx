import type { FileActionProps, RenderFileAction } from "@neore/chat-ui/chat/file-action-context";
import { Suspense } from "react";

import { lazyShellChunk } from "@/lib/native/shell-chunk";
import { useNativeCapability } from "@/lib/native/use-native-capability";

// Shell-only, so off the browser's first load. A chunk that never loads hides the action rather than breaking the chat.
const CopyFileButton = lazyShellChunk<FileActionProps>(async () => await import("./copy-file-button"));

const renderCopyFile: RenderFileAction = (props) => (
    <Suspense fallback={null}>
        <CopyFileButton {...props} />
    </Suspense>
);

/** The "Copy file" action where the desktop shell can do it, else `null`: a browser gets no extra markup. */
export const useCopyFileAction = (): RenderFileAction | null => (useNativeCapability("copy-file") ? renderCopyFile : null);
