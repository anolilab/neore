"use client";

import { isCustomModelId, parseCustomModelId } from "@neore/ai/models";
import { skipToken, useQuery } from "@tanstack/react-query";

import useIsAnonymous from "@/features/auth/hooks/use-is-anonymous";
import { useChatThread } from "@/features/chat/core/context/chat-context";
import { useModelStore } from "@/features/chat/core/stores/model-store";
import { threadTakesQueuedPicks } from "@/features/chat/core/utils/queued-picks-eligibility";
import { findLocalModelTarget } from "@/features/settings/lib/custom-models";
import { useCRPC } from "@/lib/lunora/crpc";

export type QueuedModelChoice = "failed" | "no" | "pending" | "yes";

/**
 * Whether a queued message may carry its own model and search mode: a hosted text chat that runs on the model a send names.
 * The chip's editor offers the pickers only then, and the send honours a saved pick only then, so a pick saved earlier
 * cannot outlive a switch to Auto or to a media mode. `pending` is a custom endpoint whose list has not answered yet: it may
 * turn out hosted, so a saved pick is neither offered nor dropped until it has. `failed` is a lookup that gave up: it is not taken as hosted either.
 *
 * The mode is the composer's own for this thread, the one a send reads: Audio changes only that, not the thread's saved mode.
 */
export const useQueuedModelChoiceState = (): QueuedModelChoice => {
    const { model, thread, threadId } = useChatThread();
    const { isAnonymous } = useIsAnonymous();
    const crpc = useCRPC();
    const composerMode = useModelStore((state) => state.getComposerMode(threadId || undefined));
    const custom = isCustomModelId(model);
    const { data: providers, isError } = useQuery(crpc.chat.custom_providers.listCustomProviders.queryOptions(custom && !isAnonymous ? {} : skipToken));

    // Each of these runs on a model the send does not name (`threadTakesQueuedPicks`); a guest's turn never reaches the
    // gateway's model choice either.
    if (isAnonymous || !threadTakesQueuedPicks(thread, composerMode)) {
        return "no";
    }

    if (!custom) {
        return "yes";
    }

    if (providers === undefined) {
        return isError ? "failed" : "pending";
    }

    // A custom endpoint the server can reach runs through the gateway like any hosted model; a browser-local one never does,
    // and one the list does not hold is not taken as hosted.
    const parsed = parseCustomModelId(model);
    const hosted = parsed !== null && providers.some((provider) => provider.id === parsed.providerId) && findLocalModelTarget(providers, model) === undefined;

    return hosted ? "yes" : "no";
};

const useQueuedModelChoice = (): boolean => useQueuedModelChoiceState() === "yes";

export default useQueuedModelChoice;
