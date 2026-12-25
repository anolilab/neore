import { useLingui } from "@lingui/react/macro";
import { useCallback } from "react";

import { showError, showSuccess } from "@/lib/toast";

/** Copies a chat's own address. It opens the chat for its owner and the people it is shared with; it grants nobody access. */
const useCopyChatLink = (): ((threadId: string) => Promise<void>) => {
    const { t } = useLingui();

    return useCallback(
        async (threadId: string) => {
            try {
                await navigator.clipboard.writeText(new URL(`/chat/${encodeURIComponent(threadId)}`, globalThis.location.origin).href);
                showSuccess(t`Chat link copied`);
            } catch {
                showError(t`Could not copy to the clipboard`);
            }
        },
        [t],
    );
};

export default useCopyChatLink;
