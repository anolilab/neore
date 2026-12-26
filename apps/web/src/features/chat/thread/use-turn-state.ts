import type { Id } from "@neore/backend/dataModel";
import { skipToken, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import { useCRPC } from "@/lib/lunora/crpc";

import type { TurnState } from "./changes-since-review";

/** How long no turn must be known before a prompt without a reply counts as answered by nothing. */
export const TURN_SETTLE_MS = 3000;

/**
 * Whether a turn is at work after the last message. The server saves a prompt with its turn, and a reply with the turn's end, but the
 * messages and the turn reach the page apart: either can be a moment ahead. So "no turn" is believed only once it has stood for a
 * while beside the same last message. Reads the stream the chat already follows (`ChatProvider`), under the same key.
 */
const useTurnState = (threadId: string | undefined, lastMessageId: string | undefined, isStreaming: boolean): TurnState => {
    const crpc = useCRPC();
    const { data: stream } = useQuery(
        crpc.chat.streaming.getActiveStreamForThread.queryOptions(threadId === undefined ? skipToken : { threadId: threadId as Id<"threads"> }),
    );
    const [settledAt, setSettledAt] = useState<string | undefined>();
    // `undefined` is a read that has not answered, which says nothing.
    const hasNoTurn = !isStreaming && stream === null;

    useEffect(() => {
        if (!hasNoTurn) {
            return undefined;
        }

        const timer = setTimeout(setSettledAt, TURN_SETTLE_MS, lastMessageId);

        return () => {
            clearTimeout(timer);
            // A turn can run and end beside the same last message: its end is waited out again.
            setSettledAt(undefined);
        };
    }, [hasNoTurn, lastMessageId]);

    if (!hasNoTurn) {
        return stream === undefined && !isStreaming ? "unsettled" : "running";
    }

    return lastMessageId !== undefined && settledAt === lastMessageId ? "idle" : "unsettled";
};

export default useTurnState;
