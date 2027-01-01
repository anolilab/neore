import { isThreadLocked } from "./thread-lock";

/**
 * Whether no model request may begin on a chat: locked, in the trash, or going (`deletingAt`). Every request that sends a chat's text to
 * a model outside a run takes its dispatch claim in the transaction that asks this (`agent/model-requests.ts`), so a chat that closes
 * meanwhile is never sent, and one that is closed starts none.
 */
export const closedToModelRequests = (thread: { deleted?: boolean; deletedAt?: number; deletingAt?: number; lockedAt?: number | null }): boolean =>
    thread.deleted === true || thread.deletedAt !== undefined || thread.deletingAt !== undefined || isThreadLocked(thread);
