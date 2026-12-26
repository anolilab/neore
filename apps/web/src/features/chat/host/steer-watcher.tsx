import type { Id } from "@neore/backend/dataModel";
import { useQuery } from "@tanstack/react-query";
import type { FC } from "react";
import { useEffect } from "react";

import { useCRPC } from "@/lib/lunora/crpc";

import { dropSteer, returnSteer } from "./steer-attempts";

const ANSWERED: ReadonlySet<string> = new Set(["delivered", "failed", "unknown"]);

/**
 * Reads whether the computer took the call of words added to a turn, and settles them: taken, or taken and lost (`unknown`: the agent may have them), they are
 * forgotten; a call it never took gives the words back. Draws nothing. One per steer, so two adds are each followed; it lives with the composer of the chat,
 * and what it settled while the chat was not open waits in `steer-attempts.ts` for the next box.
 */
export const SteerWatcher: FC<{ callId: string; id: string; threadId: string }> = ({ callId, id, threadId }) => {
    const crpc = useCRPC();
    const { data: delivery } = useQuery({
        ...crpc.acp.remote.getHostSteerDelivery.queryOptions({ callId, threadId: threadId as Id<"threads"> }),
        refetchInterval: 2000,
    });

    useEffect(() => {
        if (delivery === undefined || delivery === null || !ANSWERED.has(delivery)) {
            return;
        }

        if (delivery === "failed") {
            returnSteer(threadId, id);
        } else {
            dropSteer(threadId, id);
        }
    }, [delivery, id, threadId]);

    return null;
};
