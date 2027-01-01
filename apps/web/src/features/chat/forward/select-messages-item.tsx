"use client";

/**
 * "Select messages to forward" in a message's menu: enters multi-select mode on this thread with this
 * message already picked (see `forward-selection-bar.tsx`). Hidden while select
 * mode is on — the row's checkbox takes over.
 */
import type { FC } from "react";

import { useChatThread } from "@/features/chat/core/context/chat-context";
import { isValidThreadId } from "@/features/chat/core/hooks/use-validated-thread";
import { MessageEntry } from "@/features/chat/thread/message-entry";

import { selectIsSelectMode, useForwardSelectionStore } from "./forward-selection-store";

const SelectMessagesItem: FC<{ messageId: string }> = ({ messageId }) => {
    const { threadId } = useChatThread();
    const isSelectMode = useForwardSelectionStore(selectIsSelectMode(threadId));
    const start = useForwardSelectionStore((state) => state.start);

    if (isSelectMode || !isValidThreadId(threadId)) {
        return null;
    }

    return <MessageEntry id="select" onClick={() => start(threadId, messageId)} />;
};

export default SelectMessagesItem;
