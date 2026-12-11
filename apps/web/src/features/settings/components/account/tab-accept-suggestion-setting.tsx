"use client";

import { useLingui } from "@lingui/react/macro";
import { Switch } from "@neore/ui/components/switch";
import type { FC } from "react";

import SettingsRow from "@/components/settings/settings-row";
import { acceptsSuggestionWithTab, useUIStateStore } from "@/features/layout/stores/ui-state-store";

/**
 * Whether Tab inserts the suggested next prompt shown in an empty composer. On by default; off leaves Tab to move focus.
 * Saved in this browser only, not with the account.
 */
const TabAcceptSuggestionSetting: FC = () => {
    const { t } = useLingui();
    const enabled = useUIStateStore((state) => acceptsSuggestionWithTab(state.preferences));
    const setUserPreferences = useUIStateStore((state) => state.setUserPreferences);

    return (
        <SettingsRow
            control={
                <Switch
                    aria-describedby="tab-accept-suggestion-description"
                    checked={enabled}
                    id="tab-accept-suggestion"
                    onCheckedChange={(checked) => {
                        setUserPreferences({ acceptSuggestionWithTab: checked });
                    }}
                />
            }
            description={t`After a reply, an empty composer can show a suggested next prompt. Turn this off to keep Tab for moving focus; the suggestion is then not shown.`}
            descriptionId="tab-accept-suggestion-description"
            htmlFor="tab-accept-suggestion"
            title={t`Accept the suggested next prompt with Tab`}
        />
    );
};

export default TabAcceptSuggestionSetting;
