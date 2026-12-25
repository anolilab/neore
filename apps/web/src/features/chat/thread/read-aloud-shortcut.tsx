"use client";

import { useLingui } from "@lingui/react/macro";
import { getVisibleUserText } from "@neore/chat-ui/utils/page-context";
import type { FC } from "react";
import { useEffect, useRef } from "react";

import { useChatMessages, useChatThread } from "@/features/chat/core/context/chat-context";
import { isReplySpeaking, stopReplySpeech } from "@/features/chat/voice-mode/speaker";
import { showError, showInfo } from "@/lib/toast";

import { isReadAloudSupported, isReadingHeldByChat, readAloud, readingMessageId, stopReadingAloud } from "./read-aloud";

const UNFINISHED_STATUSES: ReadonlySet<string> = new Set(["pending", "streaming"]);

/**
 * Reads the open chat's latest reply aloud when the `readAloud` shortcut fires (`use-keyboard-shortcut-handler.ts`), and stops whatever is
 * being read on the next press. It takes no focus, so the message box keeps it. Reads the loaded messages rather than the DOM: the list is
 * windowed, and what this started goes on while its row is scrolled away, until the chat closes or the message goes. Renders nothing.
 */
const ReadAloudShortcutListener: FC<{ active: boolean }> = ({ active }) => {
    const { t } = useLingui();
    const { messages } = useChatMessages();
    const { threadId } = useChatThread();
    const messagesRef = useRef(messages);
    const startedRef = useRef<string | null>(null);

    useEffect(() => {
        messagesRef.current = messages;

        const started = startedRef.current;

        if (started !== null && messages.every((message) => message.id !== started)) {
            startedRef.current = null;

            if (readingMessageId() === started && isReadingHeldByChat()) {
                stopReadingAloud();
            }
        }
    }, [messages]);

    useEffect(
        () => () => {
            const started = startedRef.current;

            startedRef.current = null;

            if (started !== null && readingMessageId() === started && isReadingHeldByChat()) {
                stopReadingAloud();
            }
        },
        [threadId],
    );

    useEffect(() => {
        if (!active) {
            return undefined;
        }

        const handle = () => {
            if (readingMessageId() !== null || isReplySpeaking()) {
                stopReplySpeech();
                stopReadingAloud();

                return;
            }

            if (!isReadAloudSupported()) {
                showError(t`This browser cannot read text aloud`);

                return;
            }

            const reply = messagesRef.current.findLast((message) => message.role === "assistant");

            if (!reply) {
                showInfo(t`There is no reply to read yet`);

                return;
            }

            if (UNFINISHED_STATUSES.has(reply.status)) {
                showInfo(t`The reply is still being written`);

                return;
            }

            if (readAloud(reply.id, getVisibleUserText(reply), { heldByChat: true })) {
                startedRef.current = reply.id;
            } else {
                showInfo(t`The latest reply has no text to read aloud`);
            }
        };

        globalThis.addEventListener("readAloud", handle);

        return () => {
            globalThis.removeEventListener("readAloud", handle);
        };
    }, [active, t]);

    return null;
};

export default ReadAloudShortcutListener;
