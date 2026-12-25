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
 * The person's waiting chats, from one read of the whole list (not one per row). Asked only while `enabled`, so a list with nothing
 * waiting in it makes no query. Undefined until the read answers, or while it has failed.
 */
const useWaitingAnswer = (enabled: boolean) => {
    const crpc = useCRPC();
    const { data } = useQuery(crpc.chat.composite.getWaitingDetails.queryOptions(enabled ? {} : skipToken));

    return data;
};

/**
 * What the rows show of each waiting chat, by chat. Undefined unless the answer covers every waiting chat: a read cut short may have
 * missed a chat, and a row is then as it was without details.
 */
export const useWaitingDetails = (enabled: boolean): ReadonlyMap<string, WaitingDetail> | undefined => {
    const data = useWaitingAnswer(enabled);

    return useMemo(() => (data?.complete === true ? new Map(data.chats.map((chat) => [chat.threadId, chat])) : undefined), [data]);
};

/**
 * How many chats wait for the person, for an answer or for a command on their computer, for the desktop app's dock badge. Undefined until the read answers. A read cut short gives a
 * lower bound, and the number is shown as it is.
 */
export const useWaitingChatCount = (enabled: boolean): number | undefined => {
    const data = useWaitingAnswer(enabled);

    return data && data.chats.length + data.commandWaits;
};
