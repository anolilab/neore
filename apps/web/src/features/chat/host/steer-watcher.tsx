import type { Id } from "@neore/backend/dataModel";
import type { Steer, SteerVerdict } from "@neore/client-runtime";
import { settleDelivery } from "@neore/client-runtime";
import { useQuery } from "@tanstack/react-query";
import type { FC } from "react";
import { useEffect, useRef } from "react";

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
    // When the turn was last seen to stop running: a computer says what became of words that did not go in only after it, so the call is read a while longer.
    const endedAt = useRef<number | undefined>(undefined);

    useEffect(() => {
        endedAt.current = isTurnRunning ? undefined : (endedAt.current ?? Date.now());
    }, [isTurnRunning]);

    useEffect(() => {
        const settled = settleDelivery(delivery, steer, Date.now(), { endedAt: endedAt.current, isRunning: isTurnRunning });

        switch (settled.kind) {
            case "drop": {
                dropSteer(threadId, id);

                break;
            }
            case "give_back": {
                returnSteer(threadId, id);

                break;
            }
            case "verdict": {
                onVerdict(settled.verdict);
                dropSteer(threadId, id);

                break;
            }
            default: {
                // Still waiting: the next answer is looked at again.
                break;
            }
        }
        // The read is repeated while the call is watched, so the clock above is looked at again with each answer.
    }, [dataUpdatedAt, delivery, id, isTurnRunning, onVerdict, steer, threadId]);

    return null;
};
