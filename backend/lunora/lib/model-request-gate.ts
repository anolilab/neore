import { isThreadLocked } from "./thread-lock";

/**
 * Whether no model request may begin on a chat: locked, in the trash, or going (`deletingAt`). Every request that sends a chat's text to
 * a model outside a run takes its dispatch claim in the transaction that asks this (`agent/model-requests.ts`), so a chat that closes
 * meanwhile is never sent, and one that is closed starts none. `unlocked` is a person's own request, whose unlock proof the same
 * transaction has checked (a hand-over in a locked chat): only then does a lock not close the chat.
 */
export const closedToModelRequests = (
    thread: { deleted?: boolean; deletedAt?: number; deletingAt?: number; lockedAt?: number | null },
    { unlocked = false }: { unlocked?: boolean } = {},
): boolean => thread.deleted === true || thread.deletedAt !== undefined || thread.deletingAt !== undefined || (!unlocked && isThreadLocked(thread));
