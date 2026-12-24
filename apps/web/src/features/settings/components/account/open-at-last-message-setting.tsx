"use client";

import { useLingui } from "@lingui/react/macro";
import { Switch } from "@neore/ui/components/switch";
import type { FC } from "react";

import SettingsRow from "@/components/settings/settings-row";
import { useUIStateStore } from "@/features/layout/stores/ui-state-store";
import { captureException } from "@/lib/analytics/posthog-client";

/** Whether a chat opens at the last message the person sent instead of at its end. Off by default; saved in this browser only. */
const OpenAtLastMessageSetting: FC = () => {
    const { t } = useLingui();
    const enabled = useUIStateStore((state) => state.preferences.openAtLastMessage === true);
    const setUserPreferences = useUIStateStore((state) => state.setUserPreferences);

    return (
        <SettingsRow
            control={
                <Switch
                    aria-describedby="open-at-last-message-description"
                    checked={enabled}
                    id="open-at-last-message"
                    onCheckedChange={(checked) => {
                        try {
                            setUserPreferences({ openAtLastMessage: checked });
                        } catch (error) {
                            // The store applies the value before it writes, so the switch already shows it; only the error is reported.
                            captureException(error, { context: "open_at_last_message_setting" });
                        }
                    }}
                />
            }
            description={t`A chat opens with the last message sent to the assistant at the top, so you read the reply from its start. When this is off, it opens at the end. Saved in this browser only.`}
            descriptionId="open-at-last-message-description"
            htmlFor="open-at-last-message"
            title={t`Open chats at the last message sent`}
        />
    );
};

export default OpenAtLastMessageSetting;
