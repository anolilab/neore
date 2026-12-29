import { useRef } from "react";

import { showError } from "@/lib/toast";

import { sendHostMessage } from "./host-send";
import useHostSendErrorMessages from "./host-send-errors";

/**
 * Sends a changed prompt to the coding agent in place of the earlier one `messageId`: the chat goes on from there. Answers whether it
 * was taken; a refusal is said in a toast. The caller sends one at a time. `isTyped`: nothing in the earlier prompt says that the person did not type it.
 */
const useHostEdit = (messageId: string, threadId: string | undefined): ((text: string, isTyped: boolean) => Promise<boolean>) => {
    const messages = useHostSendErrorMessages();
    // The same words sent again are the same message: a send whose answer was lost is found, never made twice.
    const attempt = useRef<{ id: string; text: string } | undefined>(undefined);

    return async (text: string, isTyped: boolean): Promise<boolean> => {
        if (threadId === undefined) {
            return false;
        }

        if (attempt.current?.text !== text) {
            attempt.current = { id: crypto.randomUUID(), text };
        }

        const result = await sendHostMessage({ fromMessageId: messageId, requestId: attempt.current.id, text, threadId, ...(isTyped && { typed: true }) });

        if (!result.ok) {
            showError(messages[result.error]);
        }

        return result.ok;
    };
};

export default useHostEdit;
