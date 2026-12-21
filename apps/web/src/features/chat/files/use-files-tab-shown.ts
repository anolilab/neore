import type { Id } from "@neore/backend/dataModel";
import { skipToken, useQuery } from "@tanstack/react-query";

import { useFeatureFlagEnabled } from "@/lib/analytics/posthog-client";
import { useCRPC } from "@/lib/lunora/crpc";

export const HOST_FILES_FLAG = "host-files-viewer";

/**
 * Whether the right panel offers the Files tab: a coding thread that runs on a computer, with the rollout flag on. The folder's own switch
 * is the computer's and is not known here (it is not in a first-paint query), so a thread with the switch off shows the tab and says so.
 * The thread is the one the Thread tab already reads, so this asks nothing new.
 */
export const useFilesTabShown = (threadId: string | undefined): boolean => {
    const crpc = useCRPC();
    const { data: thread } = useQuery(crpc.chat.functions.getThread.queryOptions(threadId ? { threadId: threadId as Id<"threads"> } : skipToken));
    const isEnabled = useFeatureFlagEnabled(HOST_FILES_FLAG) === true;

    return isEnabled && thread?.runner === "host";
};
