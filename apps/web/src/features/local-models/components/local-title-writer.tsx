"use client";

/**
 * Has the owner's local model title the open chat, when they chose one for it (`userSettings.backgroundModel`): once when the chat is
 * opened and once after each reply, while nobody has named it. Renders nothing. A model that cannot be reached changes nothing: the
 * chat keeps the start of its prompt as its name, and the next reply, or the app where the model runs, tries again.
 */
import type { FC } from "react";
import { useEffect, useEffectEvent, useRef } from "react";

import { useUserSettings } from "@/features/auth/hooks/use-user-settings";
import { useChatMessages } from "@/features/chat/core/context/chat-context";
import { latestSettledAssistantId } from "@/features/chat/voice-mode/reply-speech";

import useLocalTitle from "../hooks/use-local-title";

const Writer: FC<{ threadId: string }> = ({ threadId }) => {
    const { messages } = useChatMessages();
    const writeTitle = useLocalTitle();
    const lastReplyId = latestSettledAssistantId(messages);
    const askedAfter = useRef<string | null>(null);

    const askOnce = useEffectEvent((replyId: string) => {
        if (askedAfter.current === replyId) {
            return;
        }

        askedAfter.current = replyId;
        writeTitle(threadId).catch((error: unknown) => {
            console.warn("The local model wrote no title:", error);
        });
    });

    useEffect(() => {
        if (lastReplyId !== null) {
            askOnce(lastReplyId);
        }
    }, [lastReplyId]);

    return null;
};

/** For a chat of the signed-in person: nobody else's settings title it. */
const LocalTitleWriter: FC<{ threadId: string }> = ({ threadId }) => {
    const { data: settings } = useUserSettings();

    return settings?.backgroundModel ? <Writer key={threadId} threadId={threadId} /> : null;
};

export default LocalTitleWriter;
