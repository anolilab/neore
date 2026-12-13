"use client";

import { useLingui } from "@lingui/react/macro";
import { Switch } from "@neore/ui/components/switch";
import type { FC } from "react";

import SettingsRow from "@/components/settings/settings-row";
import { acceptsSuggestionWithTab, useTabSaveStatus, useUIStateStore } from "@/features/layout/stores/ui-state-store";
import { captureException } from "@/lib/analytics/posthog-client";

/**
 * Whether Tab inserts the suggested next prompt shown in an empty composer. On by default; off leaves Tab to move focus.
 * Saved in this browser only, not with the account. While the store has not written the value to browser storage (the
 * browser refused it, or has no storage) the switch keeps what the person set for this tab, and the row says it will
 * not survive a reload.
 */
const TabAcceptSuggestionSetting: FC = () => {
    const { t } = useLingui();
    const enabled = useUIStateStore((state) => acceptsSuggestionWithTab(state.preferences));
    const setUserPreferences = useUIStateStore((state) => state.setUserPreferences);
    const unsaved = useTabSaveStatus((state) => state.unsaved !== undefined);

    return (
        <SettingsRow
            control={
                <Switch
                    aria-describedby={unsaved ? "tab-accept-suggestion-description tab-accept-suggestion-unsaved" : "tab-accept-suggestion-description"}
                    checked={enabled}
                    id="tab-accept-suggestion"
                    onCheckedChange={(checked) => {
                        try {
                            setUserPreferences({ acceptSuggestionWithTab: checked });
                        } catch (error) {
                            // The store applies the value before it writes, so the switch already shows it; the store keeps the save status.
                            // Only the error is reported, never the setting or the browser's snapshot.
                            captureException(error, { context: "tab_accept_suggestion_setting" });
                        }
                    }}
                />
            }
            description={t`After a reply, an empty composer can show a suggested next prompt. Turn this off to keep Tab for moving focus; the suggestion is then not shown.`}
            descriptionId="tab-accept-suggestion-description"
            htmlFor="tab-accept-suggestion"
            title={t`Accept the suggested next prompt with Tab`}
        >
            {unsaved && (
                <p className="text-destructive text-xs" id="tab-accept-suggestion-unsaved" role="alert">
                    {t`This change took effect in this tab, but this browser did not save it. It will be lost when you reload.`}
                </p>
            )}
        </SettingsRow>
    );
};

export default TabAcceptSuggestionSetting;
