"use client";

import { useUnlockProof } from "@neore/client-runtime";
import { skipToken, useQuery } from "@tanstack/react-query";

import { useImpersonating } from "@/features/admin/hooks/use-is-impersonating";
import { useChatThread } from "@/features/chat/core/context/chat-context";
import { getValidThreadId } from "@/features/chat/core/utils/thread-id";
import { useCRPC } from "@/lib/lunora/crpc";

import { usePinOverride } from "./goal-store";

/**
 * Whether the chat has a pinned goal the next send will run, read as the send reads it (`send-message.ts`): this tab's
 * pending override first, else the pin the owner's pinned-goal control keeps cached. It never fetches on its own, so a
 * chat the viewer does not own, which has no pin cached, shows none. An admin acting as the owner sends without it.
 */
const usePinnedGoalShown = (): boolean => {
    const crpc = useCRPC();
    const { threadId } = useChatThread();
    const validThreadId = getValidThreadId(threadId);
    const unlockProof = useUnlockProof(validThreadId ?? "");
    const impersonating = useImpersonating();
    const override = usePinOverride(validThreadId);
    const { data: cached } = useQuery({
        ...crpc.chat.goals.functions.getPinnedGoal.queryOptions(validThreadId ? { threadId: validThreadId as never, unlockProof } : skipToken),
        enabled: false,
    });

    if (impersonating || !validThreadId) {
        return false;
    }

    return Boolean(override === undefined ? cached : override);
};

export default usePinnedGoalShown;
