"use client";

import { useLingui } from "@lingui/react/macro";
import { buildCustomModelId, parseCustomModelId, servesModel } from "@neore/ai/models";
import { Button } from "@neore/ui/components/button";
import { PlugsIcon } from "@phosphor-icons/react";
import { useMutation, useQuery } from "@tanstack/react-query";
import type { FC } from "react";
import { toast } from "sonner";

import useCurrentModel from "@/features/chat/core/hooks/use-current-model";
import AgentSwitchConfirmDialog from "@/features/chat/model-settings/agent-switch-confirm-dialog";
import useModelCombobox from "@/features/chat/model-settings/use-model-combobox";
import type { LocalModelTarget } from "@/features/settings/lib/custom-models";
import { useCRPC } from "@/lib/lunora/crpc";

import { useLocalModelTarget } from "../hooks/use-local-model-turn";
import { EMBEDDING_MODEL } from "../lib/find-local-servers";
import { listLocalModels } from "../lib/local-client";

/** How many of the served models are offered here; the model picker has the rest. */
const OFFERED_MODELS = 4;

const GoneNotice: FC<{ served: ReadonlyArray<string>; target: LocalModelTarget; threadId: string | undefined }> = ({ served, target, threadId }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const { cancelSwitch, changeModel, confirmSwitch, pendingSwitch } = useModelCombobox({ threadId });
    const { data: providers } = useQuery(crpc.chat.custom_providers.listCustomProviders.queryOptions({}));
    const { mutateAsync: saveProvider } = useMutation(crpc.chat.custom_providers.saveCustomProvider.mutationOptions());
    const { isPending, mutate: choose } = useMutation({
        mutationFn: async (modelId: string) => {
            const provider = providers?.find((entry) => entry.id === target.providerId);

            // A turn is saved only for a model its endpoint lists, and this one may be newer than the list.
            if (provider && provider.models.every((model) => model.id !== modelId)) {
                await saveProvider({
                    baseUrl: provider.baseUrl,
                    enabled: provider.enabled,
                    id: provider.id,
                    models: [...provider.models, { id: modelId }],
                    name: provider.name,
                    supportsTools: provider.supportsTools,
                    type: provider.type,
                });
            }

            await changeModel(buildCustomModelId(target.providerId, modelId));
        },
        onError: () => {
            toast.error(t`Could not change the model. Please try again.`);
        },
    });
    const { modelId, providerName } = target;

    return (
        <div className="border-border/60 mx-2 mt-2 space-y-2 rounded-lg border px-3 py-2 text-xs" role="status">
            <p className="text-attention flex items-start gap-2">
                <PlugsIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
                {served.length === 0
                    ? t`${providerName} no longer serves ${modelId}, and lists no other chat model.`
                    : t`${providerName} no longer serves ${modelId}. Pick a model it serves now:`}
            </p>
            {served.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                    {served.slice(0, OFFERED_MODELS).map((model) => (
                        <Button
                            className="max-w-full font-mono"
                            disabled={isPending}
                            key={model}
                            onClick={() => choose(model)}
                            size="sm"
                            type="button"
                            variant="outline"
                        >
                            <span className="truncate">{model}</span>
                        </Button>
                    ))}
                </div>
            )}
            <AgentSwitchConfirmDialog onCancel={cancelSwitch} onConfirm={confirmSwitch} pending={pendingSwitch} />
        </div>
    );
};

/**
 * Says before a send that the server is up and no longer has the chat's model (it was deleted, or the server was started with
 * another one). A server that does not answer is not named here: it may only be off until it is needed, and a send says so.
 */
const LocalModelGoneNotice: FC<{ threadId: string | undefined }> = ({ threadId }) => {
    const model = useCurrentModel();
    const target = useLocalModelTarget(model);
    const { data: served } = useQuery({
        enabled: target !== undefined,
        // Loopback is instant, and a pull or a restart should clear the notice without a reload.
        queryFn: async () => await listLocalModels(target?.baseUrl ?? ""),
        queryKey: ["local-models", "served", target?.baseUrl],
        refetchInterval: ({ state }) => (target && state.data && !servesModel(state.data, target.modelId) ? 15_000 : false),
        refetchOnWindowFocus: "always",
        retry: false,
        staleTime: 30_000,
    });

    // The provider id is in the model id: a target still held from the model picked before says nothing about this one.
    if (!target || !served || parseCustomModelId(model)?.modelId !== target.modelId || servesModel(served, target.modelId)) {
        return null;
    }

    return <GoneNotice served={served.filter((id) => !EMBEDDING_MODEL.test(id))} target={target} threadId={threadId} />;
};

export default LocalModelGoneNotice;
