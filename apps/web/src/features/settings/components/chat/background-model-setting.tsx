"use client";

import { useLingui } from "@lingui/react/macro";
import type { GatewayModel } from "@neore/ai/models";
import { parseCustomModelId } from "@neore/ai/models";
import { useQuery } from "@tanstack/react-query";
import type { FC } from "react";
import { toast } from "sonner";

import { useUpdateUserSettings, useUserSettings } from "@/features/auth/hooks/use-user-settings";
import { toCustomGatewayModels } from "@/features/settings/lib/custom-models";
import { useFeatureFlagEnabled } from "@/lib/analytics/posthog-client";
import { useCRPC } from "@/lib/lunora/crpc";

import ModelSelect from "./model-select";

/** The PostHog flag that offers the setting. Off unless it is turned on. */
export const LOCAL_SMALL_JOBS_FLAG = "local-small-jobs";

const goneModel = (id: string): GatewayModel => {
    return {
        enabled: true,
        id,
        mode: "text",
        modelApiId: id,
        name: parseCustomModelId(id)?.modelId ?? id,
        provider: "custom",
        regions: [],
        supportsFileInput: false,
        supportsMultimodal: false,
        supportsTools: false,
    };
};

/** Which of the person's local models writes titles, commit and pull request text, instead of a cloud model. */
const BackgroundModelSetting: FC = () => {
    const { i18n, t } = useLingui();
    const crpc = useCRPC();
    const isOffered = useFeatureFlagEnabled(LOCAL_SMALL_JOBS_FLAG) === true;
    const { data: settings } = useUserSettings();
    const { updateExact } = useUpdateUserSettings();
    const { data: providers } = useQuery(crpc.chat.custom_providers.listCustomProviders.queryOptions({}));
    const chosen = settings?.backgroundModel || undefined;
    const models = toCustomGatewayModels(
        providers?.filter(({ type }) => type === "local-browser"),
        i18n,
    );
    const isGone = chosen !== undefined && providers !== undefined && models.every(({ id }) => id !== chosen);

    // One that was chosen stays shown without the flag: it is in effect, so it must be possible to turn it off.
    if (!isOffered && chosen === undefined) {
        return null;
    }

    return (
        <ModelSelect
            description={
                isGone
                    ? t`The model you chose is no longer one of your local models, so new chats are named after your first message. Pick another one, or let Neore write them.`
                    : t`Pick one of your local models to write them on your computer. They are then never sent to a cloud model for it, also when your model cannot be reached.`
            }
            disabled={settings === undefined}
            emptyLabel={t`Neore`}
            field="backgroundModel"
            label={t`Titles, commit and pull request text`}
            loading={providers === undefined}
            // The chosen one stays in the list, so the list opens and it can be turned off when no other model is left.
            models={isGone ? [goneModel(chosen), ...models] : models}
            onChange={(_field, modelId) => {
                updateExact({ backgroundModel: modelId ?? "" }).catch(() => toast.error(t`The setting was not saved. Please try again.`));
            }}
            row
            value={chosen}
        />
    );
};

export default BackgroundModelSetting;
