import { capabilityOf, isAvailable } from "@neore/ai/capabilities";
import type { Id } from "@neore/backend/dataModel";
import { skipToken, useQuery } from "@tanstack/react-query";
import { useCallback } from "react";

import { useChatThread } from "@/features/chat/core/context/chat-context";
import useRunnerCapabilities from "@/features/chat/core/hooks/use-runner-capabilities";
import { useCRPC } from "@/lib/lunora/crpc";

import type { ListedCheckpoint } from "./restore-plan";

/**
 * The checkpoint of one message of a coding thread, and whether the thread's runner reports file rollback at all.
 * Nothing is asked of the backend unless the thread is host-run AND the runner reports `checkpoints.fileRollback`: any
 * other thread, and a runner that does not report it, read as no checkpoint, so no control is offered for them.
 * One query per thread serves every message (`select` picks the message's own row).
 */
const useThreadCheckpoint = (messageId: string): { checkpoint: ListedCheckpoint | undefined; fileRollbackAvailable: boolean; threadId: string | undefined } => {
    const crpc = useCRPC();
    const { thread, threadId } = useChatThread();
    const report = useRunnerCapabilities();
    const fileRollbackAvailable = isAvailable(capabilityOf(report, "checkpoints.fileRollback"));
    const asked = thread?.runner === "host" && threadId !== undefined && fileRollbackAvailable;
    const select = useCallback((listed: { checkpoints: ListedCheckpoint[] }) => listed.checkpoints.find((row) => row.messageId === messageId), [messageId]);
    const { data } = useQuery({
        ...crpc.acp.checkpoints.listHostCheckpoints.queryOptions(asked ? { threadId: threadId as Id<"threads"> } : skipToken),
        select,
    });

    return { checkpoint: asked ? data : undefined, fileRollbackAvailable: asked, threadId };
};

export default useThreadCheckpoint;
