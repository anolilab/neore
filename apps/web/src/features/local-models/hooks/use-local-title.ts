import type { Id } from "@neore/backend/dataModel";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";

import { useCRPC } from "@/lib/lunora/crpc";

import { titleOf, titlePromptOf } from "../lib/background-text";
import useSmallJob from "./use-small-job";

const TITLE_TOKENS = 200;

/** `kept`: the chat needs no title, or was renamed while the model wrote one. `unusable`: the model's answer was no title. */
export type LocalTitleOutcome = "kept" | "saved" | "unusable";

/** Has the person's local model title a chat. With `regenerate` a title somebody wrote is replaced too. */
const useLocalTitle = () => {
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const askModel = useSmallJob();
    const { mutateAsync: saveTitle } = useMutation(crpc.chat.local_titles.saveLocalTitle.mutationOptions());

    return useCallback(
        async (threadId: string, { regenerate = false }: { regenerate?: boolean } = {}): Promise<LocalTitleOutcome> => {
            const id = threadId as Id<"threads">;
            const need = await queryClient.fetchQuery({
                ...crpc.chat.local_titles.getLocalTitleNeed.queryOptions({ regenerate, threadId: id }, { live: false }),
                gcTime: 0,
                staleTime: 0,
            });

            if (!need) {
                return "kept";
            }

            // The prompts are a large module, read only by who has a local model write titles.
            const { getThreadTitlePrompt } = await import("@neore/ai/prompts");
            const answer = await askModel(need.model, {
                maxTokens: TITLE_TOKENS,
                prompt: titlePromptOf(need.prompt),
                system: getThreadTitlePrompt(undefined, undefined, need.language, need.instructions),
            });
            const title = titleOf(answer);

            if (title === undefined) {
                return "unusable";
            }

            const { saved } = await saveTitle({ expectedTitleDigest: need.expectedTitleDigest, promptId: need.promptId, threadId: id, title });

            return saved ? "saved" : "kept";
        },
        [askModel, crpc, queryClient, saveTitle],
    );
};

export default useLocalTitle;
