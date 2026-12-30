"use client";

import { useLingui } from "@lingui/react/macro";
import { MessageAction } from "@neore/ui/components/ai-elements/message";
import { DropdownMenuItem } from "@neore/ui/components/dropdown-menu";
import { SpeakerHighIcon, SquareIcon } from "@phosphor-icons/react";
import type { FC } from "react";
import { useEffect, useSyncExternalStore } from "react";

import { isReadAloudSupported, isReadingHeldByChat, readAloud, readingMessageId, stopReadingAloud, subscribeToReadAloud } from "./read-aloud";

const getServerSnapshot = () => null;

/** Whether this message is being read out. */
const useIsSpeaking = (messageId: string): boolean => useSyncExternalStore(subscribeToReadAloud, readingMessageId, getServerSnapshot) === messageId;

interface ReadAloudItemProps {
    /** Language of the message, when known; the browser's voice default otherwise. */
    lang?: string;
    messageId: string;
    text: string;
}

/** The entry of a reply's menu that reads it out. */
export const ReadAloudItem: FC<ReadAloudItemProps> = ({ lang, messageId, text }) => {
    const { t } = useLingui();
    const isSpeaking = useIsSpeaking(messageId);

    // The menu opens on a click, so this never runs on the server.
    if (!isReadAloudSupported()) {
        return null;
    }

    return (
        <DropdownMenuItem onClick={() => (isSpeaking ? stopReadingAloud() : readAloud(messageId, text, { lang }))}>
            {isSpeaking ? <SquareIcon aria-hidden="true" className="size-4" /> : <SpeakerHighIcon aria-hidden="true" className="size-4" />}
            {isSpeaking ? t`Stop reading` : t`Read aloud`}
        </DropdownMenuItem>
    );
};

/** The way to stop a reading, in the reply's own bar while it is read. Mounted with the reply, so the reading ends with it. */
export const StopReadingAction: FC<{ messageId: string }> = ({ messageId }) => {
    const { t } = useLingui();
    const isSpeaking = useIsSpeaking(messageId);

    // Stop when the message that is speaking unmounts (thread switch, deletion), unless the shortcut started it (`read-aloud-shortcut.tsx`).
    useEffect(
        () => () => {
            if (readingMessageId() === messageId && !isReadingHeldByChat()) {
                stopReadingAloud();
            }
        },
        [messageId],
    );

    if (!isSpeaking) {
        return null;
    }

    return (
        <MessageAction onClick={stopReadingAloud} tooltip={t`Stop reading`}>
            <SquareIcon aria-hidden="true" className="size-4" />
        </MessageAction>
    );
};
