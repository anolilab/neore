import { isCompactCommand } from "@/features/chat/compaction/compaction-logic";
import { isClearCommand } from "@/features/chat/context-reset/context-reset-logic";
import { sendRoute } from "@/features/chat/core/utils/send-guard";
import { isForkAttempt } from "@/features/chat/fork/fork-logic";

/**
 * What a composer submit does with its draft:
 * - `compact` / `clear`: runs the command, and sends nothing;
 * - `fork`: runs the command or refuses it, and sends nothing, with files attached or text after it too (the draft stays whole);
 * - `queue`: joins the thread's local queue, as a reply is still streaming;
 * - `wait`: nothing, as a reply is streaming and this composer has no queue (a comparison, a new chat);
 * - `send`: sends it.
 */
export type ComposerSubmitIntent = "clear" | "compact" | "fork" | "queue" | "send" | "wait";

export interface ComposerSubmitState {
    hasAttachments: boolean;
    isComparisonValid: boolean;
    isStreaming: boolean;
    isThreadComposer: boolean;
    text: string;
    threadId: string | null | undefined;
}

/** The one place `handleSubmit` and its offline guard learn which branch a draft takes. */
export const composerSubmitIntent = ({
    hasAttachments,
    isComparisonValid,
    isStreaming,
    isThreadComposer,
    text,
    threadId,
}: ComposerSubmitState): ComposerSubmitIntent => {
    // A new chat has no thread yet: a command still runs there, and answers why it cannot.
    if (isThreadComposer || !threadId) {
        if (!hasAttachments && isCompactCommand(text)) {
            return "compact";
        }

        if (!hasAttachments && isClearCommand(text)) {
            return "clear";
        }

        // Before the streaming branch, and with files too: a `/fork` is never queued to reach the model later or sent with a file. The
        // command refuses (it takes no text or files) and the draft stays whole.
        if (isForkAttempt(text)) {
            return "fork";
        }
    }

    // Queue, wait or send is the shared policy (`core/utils/send-guard.ts`), which the preview dialog's run asks too. Offline is not decided here:
    // the composer asks the same function for it, with its own network state, after the commands above.
    return sendRoute({ canQueue: isThreadComposer && !isComparisonValid && Boolean(threadId), isOffline: false, isStreaming }) as ComposerSubmitIntent;
};
