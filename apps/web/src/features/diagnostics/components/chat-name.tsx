import { useLingui } from "@lingui/react/macro";
import { Link } from "@tanstack/react-router";
import type { FC } from "react";

import shownChatTitle from "@/features/chat/lib/shown-chat-title";
import { useModalState } from "@/features/layout/hooks/use-ui-state";

import type { UsageChat } from "../hooks/use-device-usage";

/** The name of a chat in words: a locked one keeps its title to itself, one that is gone has none, and one that is not known yet is a chat. */
export const useChatName = (): ((chat: UsageChat | null | undefined) => string) => {
    const { t } = useLingui();

    return (chat) => {
        if (chat === undefined) {
            return t`Chat`;
        }

        if (chat === null) {
            return t`A chat that is no longer here`;
        }

        return chat.isLocked === true ? t`Locked chat` : (shownChatTitle(chat.title, t`New chat`) ?? t`Untitled chat`);
    };
};

/** The same as a link to the chat, which closes the settings it is in. */
export const ChatName: FC<{ chat: UsageChat | null | undefined }> = ({ chat }) => {
    const name = useChatName()(chat);
    const { close } = useModalState("settings");

    return chat === undefined || chat === null ? (
        <span className="text-muted-foreground">{name}</span>
    ) : (
        <Link className="hover:underline focus-visible:underline" onClick={close} params={{ threadId: chat.threadId }} to="/chat/$threadId">
            {name}
        </Link>
    );
};
