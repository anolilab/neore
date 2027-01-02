import type { QueuedChatPrompt } from "@/features/chat/core/stores/prompt-queue-store";
import { usePromptQueueStore } from "@/features/chat/core/stores/prompt-queue-store";

/**
 * Puts a queued message that was taken out for a send back at the head of its queue, under its own id, and pauses the queue: the send
 * did not start, or may have started without the answer reaching this tab, and the person decides (Send next). `byError`: an error's
 * pause, which a held send may lift; not for a refusal the person has to fix.
 */
export const putBackQueued = (threadId: string, prompt: QueuedChatPrompt, { byError }: { byError: boolean }): void => {
    const { enqueueNext, setPaused } = usePromptQueueStore.getState();

    enqueueNext(threadId, {
        attachments: prompt.attachments,
        ...(prompt.draftFrom !== undefined && { draftFrom: prompt.draftFrom }),
        id: prompt.id,
        ...(prompt.linesOf !== undefined && { linesOf: prompt.linesOf }),
        ...(prompt.model !== undefined && { model: prompt.model }),
        ...(prompt.references !== undefined && { references: prompt.references }),
        ...(prompt.searchMode !== undefined && { searchMode: prompt.searchMode }),
        text: prompt.text,
    });
    setPaused(threadId, true, byError);
};
