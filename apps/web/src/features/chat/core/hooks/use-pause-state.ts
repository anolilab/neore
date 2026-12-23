import { skipToken, useQuery } from "@tanstack/react-query";

import { useCRPC } from "@/lib/lunora/crpc";

export interface PauseState {
    /** Since when the chat's bot has been paused: a resume names it. */
    botSince?: number;
    /** Since when everything of the person's has been paused. */
    everythingSince?: number;
    /** What holds this chat. */
    scope?: "all" | "bot";
}

/** What the person has paused that holds this chat: everything of theirs, or its bot. */
export const usePauseState = (botId: string | null | undefined, enabled = true): PauseState => {
    const crpc = useCRPC();
    const args = botId ? { botId } : {};
    const { data } = useQuery(crpc.chat.pause_scope.getPauseState.queryOptions(enabled ? args : skipToken));

    if (data?.everythingSince !== undefined) {
        return { ...data, scope: "all" };
    }

    return data?.botSince === undefined ? (data ?? {}) : { ...data, scope: "bot" };
};
