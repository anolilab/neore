"use client";

import type { MouseEvent } from "react";

import { useOpenChatClick } from "./use-open-chat";

/**
 * The click handlers for a link to a chat. The link keeps its address for the browser's own menu; the click chooses the place
 * (`useOpenChatClick`). `originThreadId` is the chat the link sits in.
 */
export const useOpenChatLinkProps = () => {
    const openChat = useOpenChatClick();

    return (threadId: string, originThreadId?: string) => {
        const onClick = (event: MouseEvent) => {
            // Shift and Alt are not placement keys: the browser keeps its own action (a new window, a download).
            if (event.shiftKey || event.altKey) {
                return;
            }

            event.preventDefault();
            openChat(threadId, event, originThreadId);
        };
        // Only the middle button places the chat.
        const onAuxClick = (event: MouseEvent) => {
            if (event.button === 1) {
                onClick(event);
            }
        };

        return { onAuxClick, onClick };
    };
};
