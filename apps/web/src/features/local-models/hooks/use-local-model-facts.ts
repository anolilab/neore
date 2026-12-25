import type { LocalModelFacts } from "@neore/ai/models";
import { skipToken, useQuery } from "@tanstack/react-query";

import type { LocalModelTarget } from "@/features/settings/lib/custom-models";

import { readLocalModelFacts } from "../lib/local-client";

/** What the local server says about the target's model. Empty until it answered, and for a server that says nothing. */
export const useLocalModelFacts = (target: LocalModelTarget | undefined, isWanted: boolean): LocalModelFacts => {
    const baseUrl = target?.baseUrl;
    const modelId = target?.modelId;
    const { data } = useQuery({
        queryFn: isWanted && baseUrl !== undefined && modelId !== undefined ? async () => await readLocalModelFacts(baseUrl, modelId) : skipToken,
        queryKey: ["local-models", "facts", baseUrl, modelId],
        retry: false,
        staleTime: 60_000,
    });

    return data ?? {};
};
