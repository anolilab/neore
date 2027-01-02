"use client";

/**
 * "Select messages to forward" in a message's menu: enters multi-select mode on this thread with this
 * message already picked (see `forward-selection-bar.tsx`). Hidden while select
 * mode is on — the row's checkbox takes over.
 */
import { isCommandReportMessage } from "@neore/chat-ui/utils/command-report";
import type { FC } from "react";

import { useChatThread } from "@/features/chat/core/context/chat-context";
import { isValidThreadId } from "@/features/chat/core/hooks/use-validated-thread";
import { MessageEntry } from "@/features/chat/thread/message-entry";
import type { UIMessage } from "@/lib/agent";

import { selectIsSelectMode, useForwardSelectionStore } from "./forward-selection-store";

const SelectMessagesItem: FC<{ message: UIMessage }> = ({ message }) => {
    const { threadId } = useChatThread();
    const isSelectMode = useForwardSelectionStore(selectIsSelectMode(threadId));
    const start = useForwardSelectionStore((state) => state.start);

    // A forward quotes a prompt under "You", which a command's report is not.
    if (isSelectMode || !isValidThreadId(threadId) || isCommandReportMessage(message)) {
        return null;
    }

    return <MessageEntry id="select" onClick={() => start(threadId, message.id)} />;
};

export default SelectMessagesItem;
