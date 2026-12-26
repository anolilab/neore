import type { ReturnedPrompt, ReturnedPrompts } from "./returned-prompts";

/** For tests: an item a failed send left in a chat, as the screen leaves it there. Returns its id. */
export const giveBack = (
    store: ReturnedPrompts,
    chat: string,
    { mayHaveBeenSent = false, reason = "x", savedThreadId, ...message }: Omit<ReturnedPrompt, "id" | "memoryOnly" | "reason"> & { reason?: string },
): string => {
    const id = store.beginSending(chat, message);

    store.settle(id, { clientMessageId: message.clientMessageId, mayHaveBeenSent, reason });

    if (savedThreadId !== undefined) {
        store.linkSaved(id, savedThreadId);
    }

    return id;
};
