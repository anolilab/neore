import type { ScopedCache } from "@/offline/cache";

import { forgetChatFiles } from "./file-tools";

/** The offline copy of one account, whose chats leave with their files: a chat it is told to forget is one the reader may no longer see. */
export const withChatFiles = (cache: ScopedCache): ScopedCache => {
    return {
        ...cache,
        forgetThreads: async (threadIds) => {
            forgetChatFiles(threadIds);
            await cache.forgetThreads(threadIds);
        },
    };
};
