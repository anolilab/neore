"use client";

import { useLingui } from "@lingui/react/macro";
import { MessageAction } from "@neore/ui/components/ai-elements/message";
import { SpeakerHighIcon, SquareIcon } from "@phosphor-icons/react";
import type { FC } from "react";
import { useCallback, useEffect, useSyncExternalStore } from "react";

import { isReadAloudSupported, isReadingHeldByChat, readAloud, readingMessageId, stopReadingAloud, subscribeToReadAloud } from "./read-aloud";

const getServerSnapshot = () => null;
const noopSubscribe = () => () => {};
const getServerSupport = () => false;

interface ReadAloudActionProps {
    /** Language of the message, when known; the browser's voice default otherwise. */
    lang?: string;
    messageId: string;
    text: string;
}

const ReadAloudAction: FC<ReadAloudActionProps> = ({ lang, messageId, text }) => {
    const { t } = useLingui();
    const current = useSyncExternalStore(subscribeToReadAloud, readingMessageId, getServerSnapshot);
    // Server snapshot `false`, so hydration matches the SSR markup and the button
    // appears on the client's follow-up render.
    const isSupported = useSyncExternalStore(noopSubscribe, isReadAloudSupported, getServerSupport);
    const isSpeaking = current === messageId;

    // Stop when the message that is speaking unmounts (thread switch, deletion), unless the shortcut started it (`read-aloud-shortcut.tsx`).
    useEffect(
        () => () => {
            if (readingMessageId() === messageId && !isReadingHeldByChat()) {
                stopReadingAloud();
            }
        },
        [messageId],
    );

    const handleClick = useCallback(() => {
        if (isSpeaking) {
            stopReadingAloud();
        } else {
            readAloud(messageId, text, { lang });
        }
    }, [isSpeaking, lang, messageId, text]);

    if (!isSupported) {
        return null;
    }

    return (
        <MessageAction onClick={handleClick} tooltip={isSpeaking ? t`Stop reading` : t`Read aloud`}>
            {isSpeaking ? <SquareIcon aria-hidden="true" className="size-4" /> : <SpeakerHighIcon aria-hidden="true" className="size-4" />}
        </MessageAction>
    );
};

export default ReadAloudAction;
