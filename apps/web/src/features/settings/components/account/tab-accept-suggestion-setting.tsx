"use client";

import { useLingui } from "@lingui/react/macro";
import { Switch } from "@neore/ui/components/switch";
import type { FC } from "react";
import { useState } from "react";

import SettingsRow from "@/components/settings/settings-row";
import { acceptsSuggestionWithTab, useUIStateStore } from "@/features/layout/stores/ui-state-store";

/**
 * Whether Tab inserts the suggested next prompt shown in an empty composer. On by default; off leaves Tab to move focus.
 * Saved in this browser only, not with the account. When the browser refuses the save the switch keeps what the person
 * set for this tab, and the row says it will not survive a reload.
 */
const TabAcceptSuggestionSetting: FC = () => {
    const { t } = useLingui();
    const enabled = useUIStateStore((state) => acceptsSuggestionWithTab(state.preferences));
    const setUserPreferences = useUIStateStore((state) => state.setUserPreferences);
    const [saveFailed, setSaveFailed] = useState(false);

    return (
        <SettingsRow
            control={
                <Switch
                    aria-describedby="tab-accept-suggestion-description"
                    checked={enabled}
                    id="tab-accept-suggestion"
                    onCheckedChange={(checked) => {
                        try {
                            setUserPreferences({ acceptSuggestionWithTab: checked });
                            setSaveFailed(false);
                        } catch {
                            // The store applies the value before it writes, so the switch already shows it; only the save failed.
                            setSaveFailed(true);
                        }
                    }}
                />
            }
            description={t`After a reply, an empty composer can show a suggested next prompt. Turn this off to keep Tab for moving focus; the suggestion is then not shown.`}
            descriptionId="tab-accept-suggestion-description"
            htmlFor="tab-accept-suggestion"
            title={t`Accept the suggested next prompt with Tab`}
        >
            {saveFailed && (
                <p className="text-destructive text-xs" role="alert">
                    {t`This change took effect in this tab, but this browser did not save it. It will be lost when you reload.`}
                </p>
            )}
        </SettingsRow>
    );
};

export default TabAcceptSuggestionSetting;
