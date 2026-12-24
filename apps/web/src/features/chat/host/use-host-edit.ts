import { useRef, useState } from "react";

import { showError } from "@/lib/toast";

import { sendHostMessage } from "./host-send";
import useHostSendErrorMessages from "./host-send-errors";

/**
 * Sends a changed prompt to the coding agent in place of the earlier one `messageId`: the chat goes on from there. Answers whether it
 * was taken; a refusal is said in a toast.
 */
const useHostEdit = (messageId: string, threadId: string | undefined): { isSending: boolean; send: (text: string) => Promise<boolean> } => {
    const messages = useHostSendErrorMessages();
    const [isSending, setIsSending] = useState(false);
    // The same words sent again are the same message: a send whose answer was lost is found, never made twice.
    const attempt = useRef<{ id: string; text: string } | undefined>(undefined);
    const isBusy = useRef(false);

    const send = async (text: string): Promise<boolean> => {
        if (threadId === undefined || isBusy.current) {
            return false;
        }

        if (attempt.current?.text !== text) {
            attempt.current = { id: crypto.randomUUID(), text };
        }

        isBusy.current = true;
        setIsSending(true);

        const result = await sendHostMessage({ fromMessageId: messageId, requestId: attempt.current.id, text, threadId });

        isBusy.current = false;
        setIsSending(false);

        if (!result.ok) {
            showError(messages[result.error]);
        }

        return result.ok;
    };

    return { isSending, send };
};

export default useHostEdit;
