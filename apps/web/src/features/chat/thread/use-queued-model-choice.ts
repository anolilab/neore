"use client";

import { isCustomModelId, parseCustomModelId } from "@neore/ai/models";
import { skipToken, useQuery } from "@tanstack/react-query";

import useIsAnonymous from "@/features/auth/hooks/use-is-anonymous";
import { useChatThread } from "@/features/chat/core/context/chat-context";
import { useModelStore } from "@/features/chat/core/stores/model-store";
import { threadTakesQueuedPicks } from "@/features/chat/core/utils/queued-picks-eligibility";
import { findLocalModelTarget } from "@/features/settings/lib/custom-models";
import { useCRPC } from "@/lib/lunora/crpc";

/**
 * Whether a queued message may carry its own model and search mode: a hosted text chat that runs on the model a send names.
 * The chip's editor offers the pickers only then, and the send honours a saved pick only then, so a pick saved earlier
 * cannot outlive a switch to Auto or to a media mode.
 *
 * The mode is the composer's own for this thread, the one a send reads: Audio changes only that, not the thread's saved mode.
 */
const useQueuedModelChoice = (): boolean => {
    const { model, thread, threadId } = useChatThread();
    const { isAnonymous } = useIsAnonymous();
    const crpc = useCRPC();
    const composerMode = useModelStore((state) => state.getComposerMode(threadId || undefined));
    const custom = isCustomModelId(model);
    const { data: providers } = useQuery(crpc.chat.custom_providers.listCustomProviders.queryOptions(custom && !isAnonymous ? {} : skipToken));
    // A custom endpoint the server can reach runs through the gateway like any hosted model; a browser-local one never does.
    // Until the endpoint list says which this is (or when it no longer lists it), it is not taken as hosted.
    const parsed = custom ? parseCustomModelId(model) : null;
    const hostedCustom =
        parsed !== null && providers?.some((provider) => provider.id === parsed.providerId) === true && findLocalModelTarget(providers, model) === undefined;

    // Each of these runs on a model the send does not name (`threadTakesQueuedPicks`); a guest's turn and a browser-local
    // model's never reach the gateway's model choice either.
    return !isAnonymous && threadTakesQueuedPicks(thread, composerMode) && (!custom || hostedCustom);
};

export default useQueuedModelChoice;
