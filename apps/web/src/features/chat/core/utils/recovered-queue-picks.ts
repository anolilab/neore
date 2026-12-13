/**
 * The model and search mode of a queued message whose send failed or was refused. The send hands its text back to the
 * composer, which has no place for them; the next send on that thread with the same text takes them, so submitting the
 * recovered draft runs as the queued message was meant to. Any other send on the thread drops them. Per thread, in memory:
 * the composer's own settings are never written.
 */

import type { QueuedOverrides } from "./prompt-queue";

const recovered = new Map<string, QueuedOverrides & { text: string }>();
// Moves on when the session ends, so a send that began under the ended session cannot write its picks after the switch.
const session = { generation: 0 };

/** The session as it is now: pass it back to `keepRecoveredPicks` from a send that began under it. */
export const recoveredPicksGeneration = (): number => session.generation;

/** The session ended (`clearPromptQueues`): no failed draft's picks outlive it, and a late failure of its sends writes nothing. */
export const clearRecoveredPicks = (): void => {
    session.generation += 1;
    recovered.clear();
};

/** Keeps the picks of a queued send that did not start, for the draft it gave back. Nothing is kept when it carried none. */
export const keepRecoveredPicks = (threadId: string, text: string, picks: QueuedOverrides, startedIn: number = session.generation): void => {
    if (startedIn !== session.generation) {
        return;
    }

    if (picks.model === undefined && picks.searchMode === undefined) {
        recovered.delete(threadId);

        return;
    }

    recovered.set(threadId, { ...picks, text: text.trim() });
};

/** The picks kept for `text` on this thread, if it is the draft they were kept for. Consumes the thread's entry either way. */
export const takeRecoveredPicks = (threadId: string, text: string): QueuedOverrides => {
    const kept = recovered.get(threadId);

    recovered.delete(threadId);

    if (kept === undefined || kept.text !== text.trim()) {
        return {};
    }

    return { ...(kept.model !== undefined && { model: kept.model }), ...(kept.searchMode !== undefined && { searchMode: kept.searchMode }) };
};
