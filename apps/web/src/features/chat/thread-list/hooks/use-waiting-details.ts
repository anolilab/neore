import { skipToken, useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import { useCRPC } from "@/lib/lunora/crpc";

/** What the server knows of one chat that waits for the person: since when, how many requests, and the question when it is one. */
export interface WaitingDetail {
    /** Open requests; one card with several questions counts once. */
    count: number;
    /** The first question, plain text the assistant wrote: never markup, and absent for an approval or a locked chat. */
    preview?: string;
    /** When the oldest open request was made. */
    since: number;
    threadId: string;
}

/**
 * What the rows show of each waiting chat, by chat, from one read of the whole list (not one per row), asked only while `enabled`, so
 * a list with nothing waiting in it makes no query. Undefined unless the answer covers every waiting chat: a read cut short may have
 * missed a chat, and a row is then as it was without details. The entries keep their identity while the server's answer for them does
 * not change, so a row reads its own and renders again only for a change of its own.
 */
export const useWaitingDetails = (enabled: boolean): ReadonlyMap<string, WaitingDetail> | undefined => {
    const crpc = useCRPC();
    const { data } = useQuery(crpc.chat.composite.getWaitingDetails.queryOptions(enabled ? {} : skipToken));

    return useMemo(() => (data?.complete === true ? new Map(data.chats.map((chat) => [chat.threadId, chat])) : undefined), [data]);
};
