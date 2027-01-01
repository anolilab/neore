import { createRequestChannel } from "@/features/chat/core/stores/request-channel-store";

/**
 * "Show what this reply's turn did": asked by a file name in the reply (`path`) or by the details panel (no path, the whole diff), answered by
 * the reply's list of changes (`host-changes.tsx`).
 */
export const turnDiffChannel = createRequestChannel<{ messageId: string; path?: string }>();
