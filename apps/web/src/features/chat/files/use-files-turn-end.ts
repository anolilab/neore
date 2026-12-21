import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef } from "react";

import { useCRPC } from "@/lib/lunora/crpc";

import { bumpFilesEpoch } from "./files-epoch";

/** The turns whose end has been counted, so the tab and the open file, which both watch, raise the epoch once between them. */
const counted = new Set<string>();
const KEPT = 50;

/**
 * Raises the thread's files epoch when a turn ends: the agent has just written to the folder. Used by the tab and by the open file's
 * panel, so a file open while another tab of the right panel is showing is still told. Reads the session the Thread tab already reads.
 */
export const useFilesTurnEnd = (threadId: string): void => {
    const crpc = useCRPC();
    const { data: hostSession } = useQuery(crpc.acp.functions.getHostSession.queryOptions({ threadId }));
    const liveStream = hostSession?.liveStreamId;
    const lastLiveStream = useRef<string | undefined>(undefined);

    useEffect(() => {
        const ended = lastLiveStream.current;

        if (ended !== undefined && liveStream === undefined && !counted.has(ended)) {
            if (counted.size >= KEPT) {
                counted.clear();
            }

            counted.add(ended);
            bumpFilesEpoch(threadId);
        }

        lastLiveStream.current = liveStream;
    }, [liveStream, threadId]);
};
