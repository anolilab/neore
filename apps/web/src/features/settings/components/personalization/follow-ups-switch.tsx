"use client";

import { useLingui } from "@lingui/react/macro";
import { Switch } from "@neore/ui/components/switch";
import type { FC } from "react";
import { toast } from "sonner";

import SettingsRow from "@/components/settings/settings-row";
import { useUpdateUserSettings, useUserSettings } from "@/features/auth/hooks/use-user-settings";

/**
 * Lets the assistant propose a reminder or a recurring task from a chat. OPT-IN: absent means off, matching the backend's
 * `userSettings.followUpsEnabled`. Nothing is created until you approve the exact schedule and prompt on the card, every time;
 * what the assistant sets up is labelled as such and can be deleted like any other task or trigger. Disabled until the settings load.
 */
const FollowUpsSwitch: FC = () => {
    const { t } = useLingui();
    const { data: userSettings } = useUserSettings();
    const { updateExact } = useUpdateUserSettings();
    const enabled = userSettings?.followUpsEnabled === true;

    const save = (checked: boolean) => {
        updateExact({ followUpsEnabled: checked })
            .then(() => {
                toast.success(checked ? t`Assistant follow-ups enabled` : t`Assistant follow-ups disabled`);

                return undefined;
            })
            .catch(() => {
                toast.error(t`Failed to update setting`);
            });
    };

    return (
        <SettingsRow
            control={
                <Switch
                    aria-describedby="follow-ups-description"
                    checked={enabled}
                    disabled={userSettings === undefined}
                    id="follow-ups-switch"
                    onCheckedChange={save}
                />
            }
            description={`${t`Let the assistant offer to set a reminder or a recurring task from a chat. You approve the exact schedule and instructions each time; nothing is created without it. Works only in your own private chats, and never after the chat holds web content or attached text, or while you have skills enabled.`} ${t`A coding agent on your computer can offer one too, if you let it use Neore's tools: only while it works on a message you wrote yourself, and what it sets up gets no access to your accounts.`}`}
            descriptionId="follow-ups-description"
            htmlFor="follow-ups-switch"
            title={t`Assistant follow-ups`}
        />
    );
};

export default FollowUpsSwitch;
