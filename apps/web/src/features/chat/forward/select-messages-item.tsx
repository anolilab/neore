"use client";

/**
 * "Select messages to forward" in a message's menu: enters multi-select mode on this thread with this
 * message already picked (see `forward-selection-bar.tsx`). Hidden while select
 * mode is on — the row's checkbox takes over.
 */
import { useLingui } from "@lingui/react/macro";
import { DropdownMenuItem } from "@neore/ui/components/dropdown-menu";
import { ListChecksIcon } from "@phosphor-icons/react";
import type { FC } from "react";

import { useChatThread } from "@/features/chat/core/context/chat-context";
import { isValidThreadId } from "@/features/chat/core/hooks/use-validated-thread";

import { selectIsSelectMode, useForwardSelectionStore } from "./forward-selection-store";

const SelectMessagesItem: FC<{ messageId: string }> = ({ messageId }) => {
    const { t } = useLingui();
    const { threadId } = useChatThread();
    const isSelectMode = useForwardSelectionStore(selectIsSelectMode(threadId));
    const start = useForwardSelectionStore((state) => state.start);

    if (isSelectMode || !isValidThreadId(threadId)) {
        return null;
    }

    return (
        <DropdownMenuItem onClick={() => start(threadId, messageId)}>
            <ListChecksIcon aria-hidden="true" className="size-4" />
            {t`Select messages to forward`}
        </DropdownMenuItem>
    );
};

export default SelectMessagesItem;
