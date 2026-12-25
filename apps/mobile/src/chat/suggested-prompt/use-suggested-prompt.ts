import type { LunoraClient, ReturnOf } from "@lunora/client";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import { pickNextPrompt } from "@neore/client-runtime";
import { useEffect, useMemo, useState } from "react";

import type { HostSession } from "../host-run/host-session";

export type SuggestionClient = Pick<LunoraClient, "subscribe">;

type Cached = ReturnOf<typeof api.chat.functions.getCachedFollowupSuggestions>;

/** The part of a row this reads. */
interface ReplyRow {
    id: string;
    isClear?: true;
    role: string;
    status: string;
}

/**
 * The newest saved reply, when it is the last message and answers something: the rule the server writes a suggestion by. Nothing before a
 * `/clear` counts.
 */
export const answeredReplyId = (rows: ReadonlyArray<ReplyRow>): string | undefined => {
    const inContext = rows.slice(rows.findLastIndex((row) => row.isClear === true) + 1);
    const last = inContext.findLast((row) => row.role !== "system");

    if (last?.role !== "assistant" || last.status !== "success" || inContext.every((row) => row.role !== "user")) {
        return undefined;
    }

    return last.id;
};

/**
 * The reply to ask a suggestion for. The server suggests for cloud chats only (`session` is `null` for one). None for rows of the saved copy
 * either, which does not know what a `/clear` cut off: `isChatRead` once the chat was read from the server.
 */
export const suggestibleReplyId = (rows: ReadonlyArray<ReplyRow>, { isChatRead, session }: { isChatRead: boolean; session: HostSession | null | undefined }): string | undefined => {
    if (!isChatRead || session !== null) {
        return undefined;
    }

    return answeredReplyId(rows);
};

export interface Suggestion {
    prompt: string;
    /** The reply it was made for: the same words for a later reply are another suggestion. */
    replyId: string;
}

/**
 * The next prompt suggested for the chat, or `undefined`. The server writes suggestions once, after a reply, when the chat's owner has them
 * on; this only follows them, and nothing here calls a model. None while a reply runs, and none made for an older reply.
 */
export const useSuggestedPrompt = ({
    client,
    isRunning,
    replyId,
    threadId,
}: {
    client: () => SuggestionClient;
    isRunning: boolean;
    replyId: string | undefined;
    threadId: string | undefined;
}): Suggestion | undefined => {
    const [cached, setCached] = useState<Cached>();

    useEffect(() => {
        if (threadId === undefined || replyId === undefined || isRunning) {
            return undefined;
        }

        return client().subscribe(
            api.chat.functions.getCachedFollowupSuggestions,
            { lastMessageId: replyId, threadId: threadId as Id<"threads"> },
            // A reload gap passes no value: the last answer stands until the next.
            (value: Cached | undefined) => {
                if (value !== undefined) {
                    setCached(value);
                }
            },
            // A chat the server refuses suggests nothing.
            { onError: () => setCached(undefined) },
        );
        // `client` answers the one client of the app.
    }, [isRunning, replyId, threadId]);

    const prompt = pickNextPrompt({ cached, enabled: true, isRunning, lastReplyId: replyId });

    return useMemo(() => {
        if (prompt === null || replyId === undefined) {
            return undefined;
        }

        return { prompt, replyId };
    }, [prompt, replyId]);
};
