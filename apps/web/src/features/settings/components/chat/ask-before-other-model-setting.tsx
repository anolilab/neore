"use client";

import { useLingui } from "@lingui/react/macro";
import { Switch } from "@neore/ui/components/switch";
import type { FC } from "react";
import { useId } from "react";

import SettingsRow from "@/components/settings/settings-row";
import { useUpdateUserSettings, useUserSettings } from "@/features/auth/hooks/use-user-settings";
import { showError } from "@/lib/toast";

/** Whether a sub-agent that would run on another model than the reply that starts it waits for an approval, whatever the tool is allowed. On unless switched off. */
const AskBeforeOtherModelSetting: FC = () => {
    const { t } = useLingui();
    const id = useId();
    const descriptionId = useId();
    const { data: settings } = useUserSettings();
    const { updateLatest } = useUpdateUserSettings();

    const save = (askBeforeOtherModel: boolean): void => {
        updateLatest(() => {
            return { askBeforeOtherModel };
        }).catch((error: unknown) => {
            showError(error instanceof Error ? error : t`Could not save the setting`);
        });
    };

    return (
        <SettingsRow
            control={
                <Switch
                    aria-describedby={descriptionId}
                    checked={settings?.askBeforeOtherModel !== false}
                    disabled={settings === undefined}
                    id={id}
                    onCheckedChange={save}
                />
            }
            description={t`A sub-agent that would run on a different model than the reply that starts it waits for your approval, also when you let the assistant start sub-agents on its own.`}
            descriptionId={descriptionId}
            htmlFor={id}
            title={t`Ask before using another model`}
        />
    );
};

export default AskBeforeOtherModelSetting;
