import { useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";

import { findLocalModelTarget } from "@/features/settings/lib/custom-models";
import { useCRPC } from "@/lib/lunora/crpc";

import type { LocalErrorInfo } from "../lib/local-errors";
import { diagnoseLocalError } from "../lib/local-errors";
import { backgroundBaseUrl, isNetworkServer, liveBaseUrl } from "../lib/network-servers";
import type { SmallJob } from "../lib/small-job";
import { askSmallJob, QUEUED_JOB_TIMEOUT_MS } from "../lib/small-job";

/** Why the local model wrote no text, in the words of a chat with it (`describeLocalError`). */
export class SmallJobError extends Error {
    public readonly info: LocalErrorInfo;

    public constructor(info: LocalErrorInfo) {
        super(info.detail ?? info.kind);
        this.name = "SmallJobError";
        this.info = info;
    }
}

/** Asks one of the person's local models for a short text. Rejects with a {@link SmallJobError}; no cloud model takes over. */
const useSmallJob = () => {
    const crpc = useCRPC();
    const queryClient = useQueryClient();

    return useCallback(
        async (model: string, job: Pick<SmallJob, "maxTokens" | "prompt" | "signal" | "system">): Promise<string> => {
            const providers = await queryClient.fetchQuery({
                ...crpc.chat.custom_providers.listCustomProviders.queryOptions({}, { live: false }),
                staleTime: 60_000,
            });
            const target = findLocalModelTarget(providers, model);

            if (!target) {
                throw new SmallJobError({ kind: "not-found" });
            }

            const baseUrl = isNetworkServer(target.baseUrl) ? await liveBaseUrl(target.baseUrl) : target.baseUrl;

            if (baseUrl === undefined) {
                throw new SmallJobError({ kind: "app-needed" });
            }

            let text: string | undefined;

            try {
                text = await askSmallJob({
                    ...job,
                    baseUrl: backgroundBaseUrl(baseUrl),
                    model: target.modelId,
                    ...(isNetworkServer(baseUrl) && { timeoutMs: QUEUED_JOB_TIMEOUT_MS }),
                });
            } catch (error) {
                throw new SmallJobError(await diagnoseLocalError(error, baseUrl));
            }

            if (text === undefined) {
                throw new SmallJobError({ kind: "empty" });
            }

            return text;
        },
        [crpc, queryClient],
    );
};

export default useSmallJob;
