import { useLingui } from "@lingui/react/macro";
import { OWNER_RUN_CODE } from "@neore/backend/chat/owner-guard-codes";
import { useCallback } from "react";

import { usePromptQueueStore } from "@/features/chat/core/stores/prompt-queue-store";
import { errorCode } from "@/features/chat/guest-links/error-code";
import { showError } from "@/lib/toast";

/**
 * Whether a stop was refused because the reply running is the thread's owner's and the person stopping is a collaborator
 * (`OWNER_RUN`, `chat/lib/owner-run-guard.ts`).
 */
export const isOwnerRunRefusal = (error: unknown): boolean => errorCode(error) === OWNER_RUN_CODE;

/** What every Stop says when the server refused it: the owner-run text for that refusal, the generic one for any other failure. */
export const useStopErrorToast = (): ((error: unknown) => void) => {
    const { t } = useLingui();

    return useCallback(
        (error: unknown) => {
            showError(isOwnerRunRefusal(error) ? t`The owner's reply is running. Only they can stop it.` : t`Could not stop the reply. Please try again.`);
        },
        [t],
    );
};

/**
 * A manual stop keeps the thread's queued prompts from sending on their own, so the queue is paused before the stop is asked (the reply
 * ending would send the next one first). Returns the way back for a stop the server refused: a collaborator's refused stop ends nothing,
 * so their queue is lifted again unless it was already paused.
 */
export const pauseQueueForStop = (threadId: string): ((error: unknown) => void) => {
    const queue = usePromptQueueStore.getState();
    const wasPaused = queue.queues[threadId]?.paused === true;

    queue.setPaused(threadId, true);

    return (error) => {
        if (!wasPaused && isOwnerRunRefusal(error)) {
            usePromptQueueStore.getState().setPaused(threadId, false);
        }
    };
};

/**
 * The composer pauses the queue itself before it asks the provider to stop; a stop the server refused ended nothing, so the pause it
 * made is lifted again here.
 */
export const liftQueuePauseOnRefusal = (threadId: string | undefined, error: unknown): void => {
    if (threadId !== undefined && isOwnerRunRefusal(error)) {
        usePromptQueueStore.getState().setPaused(threadId, false);
    }
};
