import { useLingui } from "@lingui/react/macro";
import { api } from "@neore/backend/api";
import type { Doc, Id } from "@neore/backend/dataModel";
import { useCallback, useState } from "react";

import { copyTextWhenReady } from "@/lib/clipboard";
import { formatAsMarkdown } from "@/lib/download";
import { useLunora } from "@/lib/lunora/crpc";
import { showError, showSuccess } from "@/lib/toast";

interface CopyChatMarkdown {
    copyMarkdown: (threadId: string, model: string) => Promise<void>;
    isCopying: boolean;
}

/** Copies a whole chat as Markdown: the same text as the Markdown download. A locked chat that is not unlocked is refused by the server. */
const useCopyChatMarkdown = (): CopyChatMarkdown => {
    const { t } = useLingui();
    const lunora = useLunora();
    const [isCopying, setIsCopying] = useState(false);

    const copyMarkdown = useCallback(
        async (threadId: string, model: string) => {
            setIsCopying(true);

            const read = async (): Promise<string> => {
                const data = await lunora.query(api.chat.functions.getFullThreadForExport, { model, threadId: threadId as Id<"threads"> });

                // The public thread projection has the same fields with unbranded ids; the exporter reads only the title and the date.
                return formatAsMarkdown(data.thread as unknown as Doc<"threads">, data.messages as unknown as Doc<"messages">[]);
            };

            try {
                await copyTextWhenReady(read());
                showSuccess(t`Chat copied to clipboard as Markdown`);
            } catch (error) {
                console.error("Failed to copy the chat as Markdown:", error);
                showError(t`Failed to copy chat`);
            }

            setIsCopying(false);
        },
        [lunora, t],
    );

    return { copyMarkdown, isCopying };
};

export default useCopyChatMarkdown;
