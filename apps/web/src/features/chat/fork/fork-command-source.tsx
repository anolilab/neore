"use client";

/**
 * What the composer needs for `/fork`, kept out of the composer itself: the reply list changes on every streamed chunk, and
 * subscribing the whole input to it would re-render it per chunk. This render-less component reads the list and the thread's
 * owner, and hands the composer a `fork` to call and whether the command can run (`PromptHistorySource` is its sibling).
 */

import type { FC } from "react";
import { useEffect, useMemo } from "react";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useChatMessages, useChatThread } from "@/features/chat/core/context/chat-context";

import { lastCompletedReply } from "./fork-logic";
import type { ForkCall } from "./use-fork-chat";
import useForkChat from "./use-fork-chat";

export interface ForkCommandState {
    fork: (call: ForkCall) => Promise<boolean>;
    /** Whether the chat has a finished reply and its owner is the person: the one thing the menu needs to offer the command. */
    hasTarget: boolean;
}

const ForkCommandSource: FC<{ onChange: (state: ForkCommandState) => void; threadId: string | undefined }> = ({ onChange, threadId }) => {
    const { messages } = useChatMessages();
    const { thread } = useChatThread();
    const { data: sessionData } = useAuthSession();
    // Only the owner forks (`branchThread` refuses anyone else): known from the thread row, so no read of its own. Unknown until both load.
    const viewerId = sessionData?.user?.id;
    const ownerId = thread?.userId;
    const isOwner = viewerId === undefined || ownerId === undefined || ownerId === "" ? undefined : ownerId === viewerId;
    const target = useMemo(() => lastCompletedReply(messages), [messages]);
    const { fork } = useForkChat({ isOwner, target, threadId });
    const hasTarget = target !== null && isOwner === true;

    useEffect(() => {
        onChange({ fork, hasTarget });
    }, [fork, hasTarget, onChange]);

    return null;
};

export default ForkCommandSource;
