"use client";

import { isCustomModelId } from "@neore/ai/models";

import useIsAnonymous from "@/features/auth/hooks/use-is-anonymous";
import { useChatThread } from "@/features/chat/core/context/chat-context";

import { useBotThread } from "./composer-model-selector";

/**
 * Whether a queued message may carry its own model and search mode: a hosted text chat that runs on the model a send names.
 * The chip's editor offers the pickers only then, and the send honours a saved pick only then, so a pick saved earlier
 * cannot outlive a switch to Auto or to a media mode.
 */
const useQueuedModelChoice = (): boolean => {
    const { model, thread } = useChatThread();
    const { isAnonymous } = useIsAnonymous();
    const { isBotThread } = useBotThread();

    // Each of these runs on a model the send does not name: a bot's, a switched thread's agent, Auto's route, the paired
    // computer's agent; a local model's turn never reaches the gateway; a media or group chat is not a plain text send.
    return (
        thread !== undefined &&
        thread !== null &&
        !isAnonymous &&
        !isBotThread &&
        !thread.activeAgent &&
        thread.autoModel !== true &&
        thread.runner !== "host" &&
        !thread.groupChat &&
        !thread.multiChat &&
        (thread.mode === undefined || thread.mode === "text") &&
        !isCustomModelId(model)
    );
};

export default useQueuedModelChoice;
