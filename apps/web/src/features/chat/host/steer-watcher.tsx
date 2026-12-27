import type { Id } from "@neore/backend/dataModel";
import type { Steer, SteerVerdict } from "@neore/client-runtime";
import { givesBackWords, steerStillWatched, steerVerdictOf } from "@neore/client-runtime";
import { useQuery } from "@tanstack/react-query";
import type { FC } from "react";
import { useEffect } from "react";

import { useCRPC } from "@/lib/lunora/crpc";

import { dropSteer, returnSteer } from "./steer-attempts";

/**
 * Reads what became of words added to a turn, from the call that carried them, and settles them: a call the computer never took gives the words back; one it took
 * and lost (`unknown`) is forgotten, since the agent may have them; and once the agent has done something with them (a computer that reports it) the sender is told
 * what: applied, will run next as a message, or not applied. A call that is only `delivered` is watched while its turn runs, for a computer that says no more
 * (an older app) never does, and nothing is said then. Draws nothing. One per steer; it lives with the composer of the chat, and what it settled while the chat was
 * not open waits in `steer-attempts.ts` for the next box.
 */
export const SteerWatcher: FC<{ isTurnRunning: boolean; onVerdict: (verdict: SteerVerdict) => void; steer: Steer; threadId: string }> = ({
    isTurnRunning,
    onVerdict,
    steer,
    threadId,
}) => {
    const crpc = useCRPC();
    const { data: delivery, dataUpdatedAt } = useQuery({
        ...crpc.acp.remote.getHostSteerDelivery.queryOptions({ callId: steer.callId as string, threadId: threadId as Id<"threads"> }),
        refetchInterval: 2000,
    });
    const { id } = steer;

    useEffect(() => {
        if (delivery === undefined || delivery === null || delivery === "pending") {
            return;
        }

        const verdict = steerVerdictOf(delivery);

        if (verdict !== undefined) {
            onVerdict(verdict);
            dropSteer(threadId, id);

            return;
        }

        if (givesBackWords(delivery)) {
            returnSteer(threadId, id);

            return;
        }

        // Taken by the computer, and the agent has not said what it did with the words yet: wait while the turn runs.
        if (delivery === "delivered" && steerStillWatched(steer, Date.now(), isTurnRunning)) {
            return;
        }

        dropSteer(threadId, id);
        // The read is repeated while the call is watched, so the clock above is looked at again with each answer.
    }, [dataUpdatedAt, delivery, id, isTurnRunning, onVerdict, steer, threadId]);

    return null;
};
