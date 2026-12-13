/**
 * The model and search mode of a queued message whose send failed or was refused. The send hands its text back to the
 * composer, which has no place for them; the next send on that thread with the same text takes them, so submitting the
 * recovered draft runs as the queued message was meant to. Any other send on the thread drops them. Per thread, in memory:
 * the composer's own settings are never written.
 */

import type { QueuedOverrides } from "./prompt-queue";
import { cleanPromptText } from "./prompt-queue";

const recovered = new Map<string, QueuedOverrides & { text: string }>();

/** Keeps the picks of a queued send that did not start, for the draft it gave back. Nothing is kept when it carried none. */
export const keepRecoveredPicks = (threadId: string, text: string, picks: QueuedOverrides): void => {
    if (picks.model === undefined && picks.searchMode === undefined) {
        recovered.delete(threadId);

        return;
    }

    recovered.set(threadId, { ...picks, text: cleanPromptText(text) });
};

/** The picks kept for `text` on this thread, if it is the draft they were kept for. Consumes the thread's entry either way. */
export const takeRecoveredPicks = (threadId: string, text: string): QueuedOverrides => {
    const kept = recovered.get(threadId);

    recovered.delete(threadId);

    if (kept === undefined || kept.text !== cleanPromptText(text)) {
        return {};
    }

    return { ...(kept.model !== undefined && { model: kept.model }), ...(kept.searchMode !== undefined && { searchMode: kept.searchMode }) };
};
