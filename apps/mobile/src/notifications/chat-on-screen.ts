import { useEffect } from "react";
import { AppState } from "react-native";

import { appLock } from "../app-lock/phone-lock";

/** The chat screen in front of the others, if one is. */
const front: { chat?: { threadId: string } } = {};

/** Names the chat this screen shows, while it does: not while another screen covers it (`isFocused`), nor one the reader may not read. */
export const useChatOnScreen = ({ isFocused, isRefused, threadId }: { isFocused: boolean; isRefused: boolean; threadId: string | undefined }): void => {
    useEffect(() => {
        if (threadId === undefined || !isFocused || isRefused) {
            return undefined;
        }

        const chat = { threadId };

        front.chat = chat;

        return () => {
            // The next screen may have named its chat already.
            if (front.chat === chat) {
                front.chat = undefined;
            }
        };
    }, [isFocused, isRefused, threadId]);
};

/** Whether the person sees this chat now: its screen is in front, the app is too, and the app lock does not cover it. */
export const isChatOnScreen = (threadId: string): boolean => {
    const lock = appLock.get();

    return front.chat?.threadId === threadId && AppState.currentState === "active" && lock.status === "open" && !lock.isCovered;
};
