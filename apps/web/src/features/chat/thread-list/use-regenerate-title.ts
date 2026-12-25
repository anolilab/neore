import { useLingui } from "@lingui/react/macro";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import { skipToken, useMutation, useQuery } from "@tanstack/react-query";

import useLocalTitle from "@/features/local-models/hooks/use-local-title";
import { SmallJobError } from "@/features/local-models/hooks/use-small-job";
import { describeLocalError } from "@/features/local-models/lib/local-errors";
import { useCRPC, useLunoraActionOptions } from "@/lib/lunora/crpc";
import { showError, showSuccess } from "@/lib/toast";

/**
 * A new title for a chat, from the cloud or from the local model the person chose for titles. `isLocal` is read only while `enabled`,
 * so a list of rows opens no subscription per row.
 */
const useRegenerateTitle = (threadId: string, { enabled }: { enabled: boolean }) => {
    const { i18n, t } = useLingui();
    const crpc = useCRPC();
    const { data: settings } = useQuery(crpc.auth.functions.getUserSettings.queryOptions(enabled ? {} : skipToken));
    const isLocal = Boolean(settings?.backgroundModel);
    const writeLocalTitle = useLocalTitle();
    const onError = (error: Error) => {
        console.error("Failed to regenerate the thread title:", error);
        showError(error instanceof SmallJobError ? i18n._(describeLocalError(error.info)) : error);
    };

    // The action client: a regenerate must fail now when offline, not replay later from a queue, and is one request, not retried.
    const cloud = useMutation({
        ...useLunoraActionOptions(api.chat.functions.regenerateThreadTitle),
        networkMode: "always",
        onError,
        onSuccess: () => {
            showSuccess(t`Regenerating the title`);
        },
        retry: 0,
    });
    const local = useMutation({
        mutationFn: async () => await writeLocalTitle(threadId, { regenerate: true }),
        networkMode: "always",
        onError,
        onSuccess: (outcome) => {
            if (outcome === "saved") {
                showSuccess(t`Your local model wrote a new title`);
            } else if (outcome === "kept") {
                showError(t`The chat kept its title: it has no message to title it from, or it was renamed meanwhile.`);
            } else {
                showError(t`Your local model's answer was no title. Try again, or pick a larger model in the settings.`);
            }
        },
        retry: 0,
    });

    return {
        isLocal,
        isPending: cloud.isPending || local.isPending,
        regenerate: () => {
            if (isLocal) {
                local.mutate();
            } else {
                cloud.mutate({ threadId: threadId as Id<"threads"> });
            }
        },
    };
};

export default useRegenerateTitle;
